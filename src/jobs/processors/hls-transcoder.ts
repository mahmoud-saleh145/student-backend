import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

import type { VideoConfig } from '../../config/configuration';
import { deriveContentKeyV2, formatV2KeyId } from '../../modules/playback/hls-keys';
import { HLS_CODECS, ManifestService } from '../../modules/playback/manifest.service';
import { StorageService } from '../../modules/storage/storage.service';
import { formatBytes, ScratchGuard, type ScratchAssessment } from './scratch-guard';

export interface ProbeResult {
  durationSeconds: number;
  /** DISPLAY width: the coded width with the container's rotation applied, as a player shows it. */
  width: number;
  /** DISPLAY height (see width). */
  height: number;
  /** Rotation from the stream's display matrix or `rotate` tag, normalised to 0 / 90 / 180 / 270. */
  rotation: number;
  frameRate: number;
  /**
   * Set only for a VARIABLE-frame-rate source (see `detectVariableFrameRate`):
   * the constant rate it is encoded at. Undefined for an ordinary source, whose
   * encode is then exactly what it always was.
   */
  outputFrameRate?: number;
  videoCodec: string;
  audioCodec: string;
}

/**
 * One rung of the ladder as it will be encoded. `tier` is the quality the
 * rung represents (480, 720, 1080: the length of the picture's SHORT side),
 * `width` × `height` are the even output dimensions in display orientation.
 */
export interface PlannedRendition {
  tier: number;
  width: number;
  height: number;
}

/**
 * Tiers below this are never produced: a 360p rung of a 1080p lecture is
 * unreadable for slides and code, and a ladder of 480/720/1080 covers weak
 * mobile data at 480p. A source whose short side is below this is encoded
 * once, at its own size.
 */
export const MIN_TIER = 480;

export interface HlsRendition {
  height: number;
  width: number;
  bitrateKbps: number;
  playlistKey: string;
  sizeBytes: number;
}

/**
 * A rung (one rendition) this job already encoded, verified and uploaded.
 * Remembered in the job's data after each rung, so a re-run of the SAME job
 * (laptop shut down, worker restarted, lock expired) skips it instead of
 * encoding it again. Only reused when the key scheme is identical and the
 * rung's playlist is still on R2 (a playlist is uploaded after all of its
 * segments, so its presence means the rung's upload completed).
 */
export interface RungCheckpoint extends HlsRendition {
  tier: number;
  /** Key scheme the rung was encrypted with (null = unencrypted). */
  keyVersion: string | null;
  encryptionKeyId: string | null;
  at: string;
  /**
   * What was verified on R2 when the rung finished. Reuse requires every one
   * of these to still match, so a rung that a later attempt started to
   * overwrite is never taken for a finished one.
   */
  playlistBytes: number;
  segmentCount: number;
  firstSegment: { key: string; bytes: number } | null;
  lastSegment: { key: string; bytes: number } | null;
}

/** A checkpoint write/delete that Redis cannot answer is given up after this. */
export const CHECKPOINT_PERSIST_TIMEOUT_MS = 5_000;

/** R2 marker present while a rung's upload is in progress (and after a crash mid-upload). */
export const RUNG_UPLOAD_MARKER = '.upload-in-progress';

/**
 * Runs a checkpoint callback, never waiting more than CHECKPOINT_PERSIST_TIMEOUT_MS.
 * A Redis outage queues BullMQ commands indefinitely (maxRetriesPerRequest:
 * null); the encode must not wait for it. Returns whether it completed in time.
 */
export async function persistCheckpointBounded(
  write: () => Promise<void> | void,
  timeoutMs = CHECKPOINT_PERSIST_TIMEOUT_MS,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(write)
        .then(() => true)
        .catch(() => false),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface HlsLadderResult {
  probe: ProbeResult;
  renditions: HlsRendition[];
  hlsPrefix: string;
  masterPlaylistKey: string;
  thumbnailKey?: string;
  isEncrypted: boolean;
  /** What the row must record: `derived:<id>` (v1) or `derived:v2:<root>:<id>`; unset when unencrypted. */
  encryptionKeyId?: string;
}

/**
 * The host cannot run this job right now (no scratch space, ffmpeg missing).
 * Nothing is wrong with the video, so the caller leaves the row retryable.
 */
export class TranscodeEnvironmentError extends Error {}

/**
 * The worker was told to stop (deploy, reboot, `docker stop`) while ffmpeg was
 * running. The video is fine; the job is retried when a worker is back.
 */
export class TranscodeInterruptedError extends TranscodeEnvironmentError {}

/**
 * The scratch volume fell below the configured reserve while ffmpeg was
 * running (ScratchGuard.watch). The encode is killed before the drive fills;
 * the source is untouched and the job is deferred until space is back.
 */
export class TranscodeDiskPressureError extends TranscodeEnvironmentError {}

/**
 * The encode was stopped because this attempt no longer owns the video: the
 * same generation was recorded READY by another attempt, or re-claimed by a
 * newer one (a BullMQ lock that expired while the laptop slept). Not a failure
 * of the video; the caller ends the job without writing anything.
 */
export class TranscodeSupersededError extends Error {
  override readonly name = 'TranscodeSupersededError';
}

/**
 * ffmpeg finished but what it produced does not check out (a playlist without
 * its end marker, a segment that will not demux, a duration that does not
 * match the source, an object missing on R2 after upload). Nothing is marked
 * READY on this evidence.
 */
export class TranscodeOutputError extends Error {}

/** Bitrate ladder, in kbps, tuned for lecture content (low motion, lots of text). */
export const BITRATES: Record<number, { video: number; audio: number; maxrate: number }> = {
  360: { video: 600, audio: 64, maxrate: 700 },
  480: { video: 1000, audio: 96, maxrate: 1200 },
  720: { video: 2200, audio: 128, maxrate: 2600 },
  1080: { video: 4200, audio: 128, maxrate: 5000 },
};

/** Segment uploads in flight at once. R2 is happy with more; the host's uplink is not. */
const UPLOAD_CONCURRENCY = 4;

/**
 * Attempts of ONE output upload (a segment, a playlist) before the encode is
 * given up.
 *
 * A ladder is hundreds of small PUTs made at the end of an encode that took
 * the better part of an hour. The SDK cannot retry them itself - a file stream
 * cannot be rewound - so a single dropped connection used to throw away the
 * whole encode. Each attempt here opens the file again. The pauses add up to
 * about a minute, which rides out a Wi-Fi reconnect without holding a
 * genuinely broken job for long.
 */
export const OUTPUT_UPLOAD_ATTEMPTS = 5;
export const OUTPUT_UPLOAD_BASE_DELAY_MS = 2_000;
/** How many times a read-after-write size check looks before it believes a mismatch. */
const OUTPUT_VERIFY_LOOKS = 3;

export async function withOutputRetry<T>(
  what: string,
  work: () => Promise<T>,
  options: { attempts?: number; baseDelayMs?: number; onRetry?: (message: string) => void } = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? OUTPUT_UPLOAD_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? OUTPUT_UPLOAD_BASE_DELAY_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts) throw error;
      const delay = Math.min(30_000, baseDelayMs * 2 ** (attempt - 1));
      options.onRetry?.(
        `${what} failed (${(error as Error)?.message ?? error}); attempt ${attempt + 1} of ${attempts} in ${Math.round(delay / 1000)} s`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Scratch budget.
 *
 * Peak disk during a run is the source plus ONE rendition (each rendition's
 * segments are deleted once uploaded), so the budget is source + the largest
 * rung + a floor for the key, playlists, poster and filesystem slack.
 *
 * The rung is bounded by its `-maxrate` (the encoder cannot exceed it over a
 * `-bufsize` window), so `duration × (maxrate + audio)` is a true ceiling,
 * not an average; MPEG-TS packetisation adds a few percent on top. When no
 * duration is known yet, the old source-multiple is used instead.
 */
const SCRATCH_SOURCE_MULTIPLIER = 2.5;
const SCRATCH_FLOOR_BYTES = 512 * 1024 * 1024;
const TS_OVERHEAD_MULTIPLIER = 1.08;

/**
 * How far the sum of a rendition's segment durations may stray from the
 * probed source duration before the output is rejected. HLS segmenting adds
 * audio priming and rounds to frame boundaries, so a hard equality is wrong;
 * a rung that is several percent short lost frames, and is wrong too.
 */
const DURATION_TOLERANCE_RATIO = 0.025;
const DURATION_TOLERANCE_SECONDS = 3;

/** An average frame rate more than this far BELOW the nominal one marks a variable-frame-rate source. */
const VFR_RATE_MISMATCH = 0.05;
/** Bounds for the constant rate a variable-frame-rate source is encoded at. */
const VFR_MIN_OUTPUT_FPS = 10;
const VFR_MAX_OUTPUT_FPS = 60;
/**
 * Header rates this close to each other are one constant rate written two ways
 * (30 vs 29.97): such a file cannot hide a gap worth measuring, so its frame
 * timestamps are never scanned.
 */
const VFR_SCAN_RATE_TOLERANCE = 0.005;
/**
 * A measured hole between two consecutive video frames at least this long
 * makes the source variable-frame-rate whatever its header says. The verifier
 * refuses a rendition once a hole reaches its ~5 s probe window; 2 s leaves a
 * margin and is far above the frame spacing of any real constant-rate file.
 */
const VFR_GAP_SECONDS = 2;

/** Grace between SIGTERM and SIGKILL when the worker is asked to stop. */
const CHILD_STOP_GRACE_MS = 5_000;

/**
 * Source → AES-128 HLS ladder on R2.
 *
 * Shared by the legacy local pipeline and the independent mobile pipeline; both
 * produce exactly the layout `ManifestService` serves:
 *
 *   hls/<videoId>/master.m3u8        static master (diagnostics / direct CDN)
 *   hls/<videoId>/<h>p/index.m3u8    media playlist, segment URIs relative
 *   hls/<videoId>/<h>p/seg_NNNNN.ts  MPEG-TS segments, AES-128-CBC
 *
 * Audit of the original worker code, and what changed here:
 *  - `-g` assumed 25 fps, so at 30/60 fps keyframes drifted off the segment
 *    boundaries and quality switches stuttered. The GOP now follows the probed
 *    frame rate, and `-force_key_frames` pins a keyframe to every boundary.
 *  - No `-pix_fmt`: a 10-bit or 4:2:2 source produced High10/High422 output
 *    that phone decoders refuse. Output is forced to 8-bit 4:2:0.
 *  - No stream mapping: a source with a subtitle track or a second audio track
 *    either failed or embedded the extra stream into the TS. The first video
 *    and (optionally) first audio stream are mapped explicitly.
 *  - Segments were uploaded one at a time; now `UPLOAD_CONCURRENCY` at once,
 *    and each rendition's scratch is deleted as soon as it is uploaded, so peak
 *    disk is source + one rendition rather than source + the whole ladder.
 *  - Scratch space is checked before the download rather than discovered as an
 *    ENOSPC halfway through an encode.
 *  - A thread cap (`TRANSCODE_THREADS`) keeps a core free for the push and
 *    maintenance consumers on a single-host deployment.
 *
 * Unchanged on purpose: the derived content key and IV (`ManifestService`
 * derives the same key for playback, and the six October videos were packaged
 * this way), the codec profile the master advertises, and the bitrate ladder.
 *
 * Security note: AES-128 HLS is transport encryption, not DRM. The key is
 * delivered to any client holding a live ticket, so a modified client can save
 * the decrypted stream. See docs/MOBILE_VIDEO_PIPELINE.md.
 */
/** Per-run state of HlsTranscoder (see `runs`). */
interface RunContext {
  videoId: string;
  /** This run's ffmpeg/ffprobe processes. */
  children: Set<ChildProcess>;
  /** Why this run's ffmpeg is being killed for disk pressure, if it is. */
  aborting: string | null;
  /** Why this run lost ownership of its video, if it did. */
  superseded: string | null;
}

@Injectable()
export class HlsTranscoder implements OnModuleDestroy {
  private readonly logger = new Logger(HlsTranscoder.name);
  private readonly cfg: VideoConfig;
  /** ffmpeg/ffprobe processes currently running (every run), so a shutdown can stop them. */
  private readonly children = new Set<ChildProcess>();
  private stopping = false;
  /**
   * One context per run() in flight. With MOBILE_JOB_CONCURRENCY > 1 two videos
   * run in this process at once, so "aborting" and "superseded" belong to a
   * run, never to the transcoder: stopping one video must not touch the other.
   */
  private readonly runs = new Set<RunContext>();
  /** The run the current async call chain belongs to (set by run()). */
  private readonly runScope = new AsyncLocalStorage<RunContext>();

  /** See CHECKPOINT_PERSIST_TIMEOUT_MS; a field so tests can shorten it. */
  protected checkpointTimeoutMs = CHECKPOINT_PERSIST_TIMEOUT_MS;

  constructor(
    private readonly storage: StorageService,
    config: ConfigService,
    private readonly guard: ScratchGuard,
  ) {
    this.cfg = config.getOrThrow<VideoConfig>('video');
  }

  /**
   * Kills the running ffmpeg for a reason other than shutdown (disk pressure).
   * The pending exec() rejects with TranscodeDiskPressureError.
   */
  abortActive(reason: string, videoId?: string): void {
    for (const run of this.targetRuns(videoId)) {
      run.aborting = reason;
      HlsTranscoder.stopChildren(run.children);
    }
  }

  /**
   * Stops the running encode because this attempt no longer owns the video.
   * The running ffmpeg is killed and no further ffmpeg or upload starts; the
   * pending run() rejects with TranscodeSupersededError.
   */
  abortSuperseded(reason: string, videoId?: string): void {
    for (const run of this.targetRuns(videoId)) {
      if (run.superseded) continue;
      run.superseded = reason;
      HlsTranscoder.stopChildren(run.children);
    }
  }

  /** The runs an abort applies to: that video's, or (no id, the original API) every run. */
  private targetRuns(videoId?: string): RunContext[] {
    return [...this.runs].filter((r) => videoId === undefined || r.videoId === videoId);
  }

  private static stopChildren(children: Iterable<ChildProcess>): void {
    for (const child of children) {
      child.kill('SIGTERM');
      const hammer = setTimeout(() => child.kill('SIGKILL'), CHILD_STOP_GRACE_MS);
      hammer.unref();
      child.once('exit', () => clearTimeout(hammer));
    }
  }

  private throwIfSuperseded(): void {
    const superseded = this.runScope.getStore()?.superseded;
    if (superseded) throw new TranscodeSupersededError(superseded);
  }

  /** How many runs are in flight in this process (diagnostics and tests). */
  get activeRuns(): number {
    return this.runs.size;
  }

  /**
   * The preflight alone, for a caller that wants to DEFER a job rather than
   * claim it when the host cannot hold it: source size, the scratch budget and
   * the guard's verdict, without downloading or writing anything.
   */
  async preflight(params: {
    workDir: string;
    sourceKey: string;
    durationSeconds?: number;
    ladder: number[];
    guardId: string;
  }): Promise<
    | { sourceMissing: true; sourceBytes: null; budgetBytes: 0; assessment: null }
    | { sourceMissing: false; sourceBytes: number; budgetBytes: number; assessment: ScratchAssessment }
  > {
    const size = await this.storage.objectSize('uploads', params.sourceKey);
    if (size === null) return { sourceMissing: true, sourceBytes: null, budgetBytes: 0, assessment: null };
    const budgetBytes = HlsTranscoder.scratchNeeded(size, {
      durationSeconds: params.durationSeconds,
      ladder: params.ladder,
    });
    await mkdir(params.workDir, { recursive: true }).catch(() => undefined);
    const assessment = await this.guard.assess(params.workDir, budgetBytes, params.guardId);
    return { sourceMissing: false, sourceBytes: size, budgetBytes, assessment };
  }

  /**
   * Nest calls this on SIGTERM/SIGINT (the worker enables shutdown hooks).
   * BullMQ waits for the active job, which would otherwise mean waiting for
   * an hour-long encode; killing ffmpeg makes the job fail as "interrupted"
   * at once, and the queue retries it when a worker is back.
   */
  onModuleDestroy(): void {
    this.stopping = true;
    for (const child of this.children) {
      child.kill('SIGTERM');
      const hammer = setTimeout(() => child.kill('SIGKILL'), CHILD_STOP_GRACE_MS);
      hammer.unref();
      child.once('exit', () => clearTimeout(hammer));
    }
  }

  /**
   * ffmpeg `-threads`. An explicit cap wins; `0` means "every core but one",
   * so the push and maintenance consumers (and the laptop's owner) keep a
   * core while a lecture encodes. ffmpeg's own default would take them all.
   */
  effectiveThreads(): number {
    if (this.cfg.transcodeThreads > 0) return this.cfg.transcodeThreads;
    return Math.max(2, availableParallelism() - 1);
  }

  /**
   * Runs the whole pipeline inside `workDir`, which the caller owns and removes.
   * Progress is reported 0–100; the caller maps it onto the job.
   */
  async run(params: {
    videoId: string;
    sourceKey: string;
    workDir: string;
    ladder: number[];
    encrypt: boolean;
    /** Duration already on the row, if any; sharpens the preflight before download. */
    durationSeconds?: number;
    onProgress?: (percent: number) => Promise<void> | void;
    /** Rungs this job already finished (see RungCheckpoint). */
    completedRungs?: RungCheckpoint[];
    /** Called after each rung is verified and uploaded, to persist its checkpoint. */
    onRungCompleted?: (rung: RungCheckpoint) => Promise<void> | void;
    /** Called before a checkpointed rung is uploaded again, to forget its checkpoint. */
    onRungInvalidated?: (tier: number) => Promise<void> | void;
    /**
     * Takes an encode slot right before each rung's ffmpeg ENCODE; it is
     * released as soon as that encode exits (verification, upload and
     * checkpoints run without it). Rejects when no slot frees up in time, and
     * the caller defers the job. Absent = no slot (tests, tools).
     */
    acquireEncodeSlot?: (cancelled: () => string | null) => Promise<{ release(): Promise<void> }>;
  }): Promise<HlsLadderResult> {
    const { videoId, sourceKey, workDir } = params;
    const progress = async (pct: number) => {
      await params.onProgress?.(Math.max(0, Math.min(100, Math.round(pct))));
    };

    await mkdir(workDir, { recursive: true });
    // Preflight 1: before anything is downloaded. Refuses outright when the
    // host cannot hold the source plus the largest rung, every other job's
    // reservation and the configured reserve.
    const { sourceBytes, budgetBytes } = await this.assertScratchSpace(workDir, sourceKey, videoId, {
      durationSeconds: params.durationSeconds,
      ladder: params.ladder,
    });

    // The budget is reserved for the whole run so a second worker on this host
    // sees it, and free space is watched so a drive that fills up for another
    // reason (someone copying files) stops the encode before Windows suffers.
    const release = await this.guard.reserve(videoId, budgetBytes);
    const run: RunContext = { videoId, children: new Set(), aborting: null, superseded: null };
    this.runs.add(run);
    const stopWatching = this.guard.watch(workDir, (free) => {
      run.aborting = `scratch volume below the ${formatBytes(this.guard.minFreeBytes)} reserve (${formatBytes(free)} free)`;
      HlsTranscoder.stopChildren(run.children);
    });
    try {
      return await this.runScope.run(run, () => this.runPipeline(params, sourceBytes, progress));
    } finally {
      stopWatching();
      this.runs.delete(run);
      await release().catch(() => undefined);
    }
  }

  private async runPipeline(
    params: Parameters<HlsTranscoder['run']>[0],
    sourceBytes: number,
    progress: (pct: number) => Promise<void>,
  ): Promise<HlsLadderResult> {
    const { videoId, sourceKey, workDir } = params;

    // 1. download ----------------------------------------------------------
    await progress(3);
    const sourcePath = join(workDir, 'source.bin');
    await this.storage.downloadToFile('uploads', sourceKey, sourcePath);

    // 2. probe -------------------------------------------------------------
    await progress(8);
    const probe = await this.probe(sourcePath);
    this.logger.log(
      `probe ${videoId}: ${probe.width}x${probe.height} ${Math.round(probe.durationSeconds)}s ` +
        `${probe.frameRate}fps ${probe.videoCodec}/${probe.audioCodec}` +
        (probe.outputFrameRate ? ` (variable frame rate: encoding at a constant ${probe.outputFrameRate} fps)` : ''),
    );

    const planned = HlsTranscoder.planRenditions(params.ladder, probe.width, probe.height);
    const targets = planned.map((p) => p.tier);
    this.logger.log(
      `plan ${videoId}: ${planned.map((p) => `${p.tier}p (${p.width}x${p.height})`).join(', ')}` +
        (probe.rotation ? ` [rotation ${probe.rotation}°]` : ''),
    );

    // Preflight 2: the exact duration and the real rungs are known now, and the
    // source is already on disk, so only the largest rung must still fit.
    await this.assertFreeSpace(
      workDir,
      HlsTranscoder.largestRungBytes(probe.durationSeconds, targets) + SCRATCH_FLOOR_BYTES,
      `the ${Math.max(...targets)}p rung of a ${Math.round(probe.durationSeconds)} s, ` +
        `${Math.round(sourceBytes / 1048576)} MB source`,
    );

    // 3. encryption key ------------------------------------------------------
    // v1: one key and one IV for the whole video, written once. v2: a key per
    // rung, written in the loop below (see hls-keys.ts).
    const keyVersion = params.encrypt ? this.cfg.keyVersion : null;
    let v2Root: string | undefined;
    if (keyVersion === 'v2') {
      v2Root = this.cfg.keyRoots[this.cfg.keyRootId];
      if (!v2Root) {
        throw new TranscodeEnvironmentError(
          `HLS_KEY_VERSION=v2 but key root "${this.cfg.keyRootId}" is not configured on this worker`,
        );
      }
    }
    const v1KeyInfoPath = keyVersion === 'v1' ? await this.writeKeyInfo(workDir, videoId) : undefined;
    const encryptionKeyId =
      keyVersion === 'v2' ? formatV2KeyId(this.cfg.keyRootId, videoId)
      : keyVersion === 'v1' ? `derived:${videoId}`
      : undefined;

    // 4. encode + upload, one rendition at a time ------------------------------
    const renditions: HlsRendition[] = [];
    const hlsPrefix = StorageService.keys.hlsPrefix(videoId);
    for (const [index, rung] of planned.entries()) {
      const { tier, width, height } = rung;
      const rate = HlsTranscoder.rateForTier(tier);
      const outDir = join(workDir, `${tier}p`);
      await mkdir(outDir, { recursive: true });

      let keyInfoPath = v1KeyInfoPath;
      let keyPath = v1KeyInfoPath ? join(workDir, 'enc.key') : undefined;
      if (keyVersion === 'v2') {
        ({ keyInfoPath, keyPath } = await this.writeKeyInfoV2(workDir, videoId, tier, v2Root!));
      }

      // Encoding is ~70% of a rung's time, uploading the rest; ffmpeg's own
      // progress stream drives the first part so a 2-hour encode is not one
      // silent jump.
      // CHECKPOINT: a rung this job already finished is reused, not re-encoded.
      const done = await this.reusableRung(params.completedRungs, rung, keyVersion, encryptionKeyId ?? null, hlsPrefix);
      if (done) {
        this.logger.warn(
          `HLS_RUNG_REUSED video=${videoId} tier=${tier}p finishedAt=${done.at}: verified on R2, not encoded again`,
        );
        renditions.push({ height: done.height, width: done.width, bitrateKbps: done.bitrateKbps, playlistKey: done.playlistKey, sizeBytes: done.sizeBytes });
        await progress(10 + ((index + 1) / targets.length) * 75);
        continue;
      }

      const rungStart = 10 + (index / targets.length) * 75;
      const rungSpan = 75 / targets.length;
      let lastReported = -1;
      // The encode slot covers the ffmpeg ENCODE only: the download before it
      // and the verification and upload after it overlap another video's encode.
      this.throwIfSuperseded();
      // `cancelled` lets a wait for the slot end as soon as this run is superseded.
      const scope = this.runScope.getStore();
      const encodeSlot = params.acquireEncodeSlot
        ? await params.acquireEncodeSlot(() => scope?.superseded ?? null)
        : null;
      this.throwIfSuperseded();
      try {
        await this.exec(
          this.cfg.ffmpegPath,
          HlsTranscoder.ffmpegArgs({
            sourcePath,
            outDir,
            height,
            width,
            bitrateKbps: rate.video,
            maxrateKbps: rate.maxrate,
            audioKbps: rate.audio,
            keyInfoPath,
            perSegmentIv: keyVersion === 'v2',
            segmentSeconds: this.cfg.segmentSeconds,
            frameRate: probe.frameRate,
            constantFrameRate: probe.outputFrameRate,
            threads: this.effectiveThreads(),
          }),
          {
            onStdoutLine: (line) => {
              const encoded = HlsTranscoder.parseProgressSeconds(line);
              if (encoded === null || probe.durationSeconds <= 0) return;
              const pct = Math.floor(rungStart + rungSpan * 0.7 * Math.min(1, encoded / probe.durationSeconds));
              if (pct > lastReported) {
                lastReported = pct;
                void progress(pct);
              }
            },
          },
        );
      } finally {
        await encodeSlot?.release().catch(() => undefined);
      }
      await progress(rungStart + rungSpan * 0.7);

      // Nothing leaves the host unverified: the playlist must be complete,
      // every segment must demux (and decrypt), and the rung must be as long
      // as the source.
      await this.verifyRendition(outDir, probe, keyPath);

      // OVERWRITE PROTECTION. From here this rung's R2 objects are being
      // replaced. The marker (an R2 object, so it needs no Redis) makes every
      // later attempt refuse to reuse this rung until the upload has finished
      // and been verified; the stale checkpoint is also forgotten (bounded).
      const markerKey = `${hlsPrefix}${tier}p/${RUNG_UPLOAD_MARKER}`;
      await this.uploadWithRetry(markerKey, () =>
        this.storage.putObject({
          bucket: 'media',
          objectKey: markerKey,
          body: Buffer.from(new Date().toISOString()),
          contentType: 'text/plain',
          cacheControl: 'no-store',
        }),
      );
      if (params.completedRungs?.some((c) => c.tier === tier) && params.onRungInvalidated) {
        const forgotten = await persistCheckpointBounded(() => params.onRungInvalidated!(tier), this.checkpointTimeoutMs);
        if (!forgotten) {
          this.logger.warn(
            `HLS_CHECKPOINT_INVALIDATE_DEFERRED video=${videoId} tier=${tier}p: Redis did not answer; the R2 upload marker still blocks reuse`,
          );
        }
      }

      const uploaded = await this.uploadRendition(outDir, hlsPrefix, tier);
      // Verified (sizes read back) inside uploadRendition. Only now may the
      // rung be reused by a later attempt.
      // deleteObject() swallows its own errors, so confirm the marker is gone.
      await this.storage.deleteObject('media', markerKey).catch(() => undefined);
      const markerCleared = await this.storage
        .objectSizeStrict('media', markerKey)
        .then((size) => size === null)
        .catch(() => false);
      const finished: HlsRendition = {
        height,
        width,
        bitrateKbps: rate.video + rate.audio,
        playlistKey: `${hlsPrefix}${tier}p/index.m3u8`,
        sizeBytes: uploaded.totalBytes,
      };
      renditions.push(finished);
      // Best effort and bounded: a checkpoint that cannot be saved (or a marker
      // that could not be removed) only means a re-run encodes this rung again.
      if (markerCleared && params.onRungCompleted) {
        const saved = await persistCheckpointBounded(() =>
          params.onRungCompleted!({
            ...finished,
            tier,
            keyVersion: keyVersion ?? null,
            encryptionKeyId: encryptionKeyId ?? null,
            at: new Date().toISOString(),
            playlistBytes: uploaded.playlistBytes,
            segmentCount: uploaded.segmentCount,
            firstSegment: uploaded.firstSegment,
            lastSegment: uploaded.lastSegment,
          }),
          this.checkpointTimeoutMs,
        );
        if (!saved) {
          this.logger.warn(
            `HLS_CHECKPOINT_NOT_SAVED video=${videoId} tier=${tier}p: Redis did not answer in time; encoding continues`,
          );
        }
      }
      // Free the scratch for this rendition before encoding the next one.
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
      await progress(10 + ((index + 1) / targets.length) * 75);
    }

    // 5. static master ----------------------------------------------------------
    // The API serves a per-session master (ManifestService); this one is for
    // diagnostics and any future direct-CDN path.
    const masterPlaylistKey = StorageService.keys.hlsMaster(videoId);
    // The master is what makes the ladder discoverable: never from a superseded attempt.
    this.throwIfSuperseded();
    await this.uploadWithRetry(masterPlaylistKey, () =>
      this.storage.putObject({
        bucket: 'media',
        objectKey: masterPlaylistKey,
        body: HlsTranscoder.buildStaticMaster(renditions),
        contentType: 'application/vnd.apple.mpegurl',
        cacheControl: 'no-store',
      }),
    );

    // 6. poster frame ---------------------------------------------------------
    await progress(90);
    const thumbnailKey = await this.extractThumbnail(sourcePath, workDir, videoId, probe.durationSeconds);

    await progress(100);
    return {
      probe,
      renditions,
      hlsPrefix,
      masterPlaylistKey,
      thumbnailKey,
      isEncrypted: params.encrypt,
      encryptionKeyId,
    };
  }

  // ---------------------------------------------------------------------------
  // Planning (pure; unit-tested)
  // ---------------------------------------------------------------------------

  /**
   * The checkpoint for `rung` if it may be reused. ALL of these must hold:
   *   - same tier, output size, key scheme and key id (the v2 key id names the
   *     key root, so a rotated root never matches);
   *   - its playlist and segments under this video's prefix and rung folder;
   *   - no upload-in-progress marker for the rung on R2 (an attempt that
   *     started overwriting it and did not finish leaves one);
   *   - the playlist, first and last segment on R2 still have the exact sizes
   *     verified when the rung finished.
   * Anything else - or any storage read that fails - means "encode it again",
   * never "assume it is there".
   */
  private async reusableRung(
    checkpoints: RungCheckpoint[] | undefined,
    rung: PlannedRendition,
    keyVersion: string | null | undefined,
    encryptionKeyId: string | null,
    hlsPrefix: string,
  ): Promise<RungCheckpoint | null> {
    const c = checkpoints?.find((x) => x.tier === rung.tier);
    if (!c) return null;
    if (c.width !== rung.width || c.height !== rung.height) return null;
    if ((c.keyVersion ?? null) !== (keyVersion ?? null) || (c.encryptionKeyId ?? null) !== encryptionKeyId) return null;
    const folder = `${hlsPrefix}${rung.tier}p/`;
    if (c.playlistKey !== `${folder}index.m3u8`) return null;
    // A checkpoint without the verification fields is not trusted.
    if (!(c.playlistBytes > 0) || !(c.segmentCount > 0) || !c.firstSegment || !c.lastSegment) return null;
    if (!c.firstSegment.key.startsWith(folder) || !c.lastSegment.key.startsWith(folder)) return null;
    try {
      // Strict: 'storage could not be asked' throws (no reuse); only a definite
      // 'not there' lets the check continue. exists() would answer false for both.
      if ((await this.storage.objectSizeStrict('media', `${folder}${RUNG_UPLOAD_MARKER}`)) !== null) return null;
      const probes: Array<[string, number]> = [
        [c.playlistKey, c.playlistBytes],
        [c.firstSegment.key, c.firstSegment.bytes],
        [c.lastSegment.key, c.lastSegment.bytes],
      ];
      for (const [key, bytes] of probes) {
        if ((await this.storage.objectSizeStrict('media', key)) !== bytes) return null;
      }
      return c;
    } catch {
      return null;
    }
  }

  /**
   * The ladder for ONE source, from its display dimensions.
   *
   * Policy (2026-11-09):
   *   short side ≥ 1080 → 1080p, 720p, 480p
   *   720 ≤ short side < 1080 → 720p, 480p
   *   480 ≤ short side < 720 → 480p
   *   short side < 480 → one rung at the source's own size
   *
   * A tier is the length of the picture's SHORT side, so a portrait phone
   * recording of 720×1280 is a 720p source (its 720p rung is 720×1280, its
   * 480p rung 480×854) and is never stretched into a landscape frame. The
   * aspect ratio is kept exactly (the long side scales with the short one and
   * is rounded to an even number), nothing is ever upscaled, nothing below
   * `MIN_TIER` is produced however `TRANSCODE_LADDER` is set, and every
   * dimension is even for H.264 4:2:0.
   */
  static planRenditions(ladder: number[], displayWidth: number, displayHeight: number): PlannedRendition[] {
    const w = Math.max(2, Math.floor(displayWidth));
    const h = Math.max(2, Math.floor(displayHeight));
    const portrait = h > w;
    const short = Math.min(w, h);
    const long = Math.max(w, h);
    const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

    const tiers = [...new Set(ladder.filter((t) => Number.isFinite(t) && t >= MIN_TIER).map((t) => even(t)))]
      .filter((t) => t <= short)
      .sort((a, b) => a - b);

    if (tiers.length === 0) {
      // Below the smallest tier: encode once at the source's own (even) size.
      const shortOut = Math.max(2, Math.floor(short / 2) * 2);
      const longOut = Math.max(2, Math.floor(long / 2) * 2);
      return [portrait ? { tier: shortOut, width: shortOut, height: longOut } : { tier: shortOut, width: longOut, height: shortOut }];
    }

    return tiers.map((tier) => {
      const longOut = even((long * tier) / short);
      return portrait ? { tier, width: tier, height: longOut } : { tier, width: longOut, height: tier };
    });
  }

  /** Bitrate profile for a tier: its own, else the largest profile below it, else the smallest. */
  static rateForTier(tier: number): { video: number; audio: number; maxrate: number } {
    if (BITRATES[tier]) return BITRATES[tier]!;
    const keys = Object.keys(BITRATES).map(Number).sort((a, b) => a - b);
    const below = keys.filter((k) => k <= tier);
    return BITRATES[below.length ? below[below.length - 1]! : keys[0]!]!;
  }

  /** Widths must be even for H.264 chroma subsampling. */
  static evenWidth(sourceWidth: number, sourceHeight: number, targetHeight: number): number {
    const ratio = sourceWidth / Math.max(1, sourceHeight);
    return Math.max(2, Math.round((targetHeight * ratio) / 2) * 2);
  }

  /**
   * A VARIABLE-frame-rate source, and the constant rate to encode it at.
   *
   * Screen recorders write a frame only when the screen changes, so a static
   * slide can leave 10-20 seconds with no video frame at all. During such a gap
   * the video encoder emits nothing until the next real frame, and with the
   * default interleaving the muxer writes the audio up to 10 s ahead: one HLS
   * segment carries ~10 s of audio and the next none (silence after a seek
   * there), and our output verifier's demuxer sees only audio in its probe
   * window ("dimensions not set") and refuses the rendition. Seen on 3
   * production lectures in Nov 2026; 12 of the library's sources have such gaps.
   * The encode of such a source therefore interleaves strictly
   * (`-max_interleave_delta 0`) and runs at a constant rate.
   *
   * The tell is in the stream header: `r_frame_rate` (the nominal/timebase
   * rate, e.g. 60 or 90000/1) disagrees with `avg_frame_rate` (frames actually
   * present / duration). An ordinary constant-rate file has the two equal (or
   * within rounding, 30 vs 29.97), and gets `undefined` here, so its encode is
   * unchanged.
   *
   * The output rate is the source's own average, rounded and bounded, so motion
   * is not sped up or thinned out; ffmpeg's `-fps_mode cfr` repeats the last
   * frame through each gap, on the source's timestamps, so audio stays in sync.
   * Verified on the failed lecture cmv5oikhx: the old encode was refused, the
   * new one passes the verifier with every segment carrying its own audio and
   * video and decoding on its own.
   */
  static detectVariableFrameRate(rFrameRate?: string, avgFrameRate?: string): number | undefined {
    const rate = (value?: string): number | null => {
      if (!value) return null;
      const [num, den] = value.split('/').map(Number);
      if (!num || !den) return null;
      const r = num / den;
      return Number.isFinite(r) && r > 0 ? r : null;
    };
    const nominal = rate(rFrameRate);
    const average = rate(avgFrameRate);
    if (nominal === null || average === null || average > 120) return undefined;
    // Only frames MISSING relative to the nominal rate are gaps. An average
    // ABOVE the nominal (seen as 15 vs ~19 on 24 library sources) is a header
    // quirk, not a gap; those sources keep their existing encode.
    const variable = nominal > 120 || average < nominal * (1 - VFR_RATE_MISMATCH);
    if (!variable) return undefined;
    return Math.min(VFR_MAX_OUTPUT_FPS, Math.max(VFR_MIN_OUTPUT_FPS, Math.round(average)));
  }

  /**
   * Whether the header alone leaves the question open, so the frame timestamps
   * must be MEASURED (`longestFrameGapSeconds`).
   *
   * `detectVariableFrameRate` reads only the two header rates, and they cannot
   * tell these apart: an Android screen recording with nominal 6 and average
   * 23.58 that plays evenly (24 library sources), and one with the very same
   * header that has 18 s holes while the slide is static (cmvzq9sip, refused by
   * the verifier six times with "dimensions not set"). So when the header rule
   * says "not variable" but the two rates still disagree by more than rounding,
   * the answer comes from the timestamps. A file whose rates agree is never
   * scanned and keeps its exact encode.
   */
  static needsFrameGapScan(rFrameRate?: string, avgFrameRate?: string): boolean {
    if (HlsTranscoder.detectVariableFrameRate(rFrameRate, avgFrameRate) !== undefined) return false;
    const rate = (value?: string): number | null => {
      if (!value) return null;
      const [num, den] = value.split('/').map(Number);
      if (!num || !den) return null;
      const r = num / den;
      return Number.isFinite(r) && r > 0 ? r : null;
    };
    const nominal = rate(rFrameRate);
    const average = rate(avgFrameRate);
    if (nominal === null || average === null || average > 120) return false;
    return Math.abs(average - nominal) > nominal * VFR_SCAN_RATE_TOLERANCE;
  }

  /**
   * The longest hole between consecutive video frames, in seconds, from
   * ffprobe's packet timestamps (one `pts_time` per line, any order: B-frames
   * are stored out of presentation order). Lines that are not a number are
   * ignored. 0 when there are fewer than two frames.
   */
  static longestFrameGapSeconds(ptsLines: string): number {
    const times = ptsLines
      .split(/\r?\n/)
      .map((line) => line.split(',')[0]?.trim() ?? '')
      .filter((text) => text !== '')
      .map(Number)
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);
    let longest = 0;
    for (let i = 1; i < times.length; i += 1) longest = Math.max(longest, times[i]! - times[i - 1]!);
    return longest;
  }

  /**
   * The constant rate for a source whose header looked harmless but whose
   * measured frame gaps are not: the source's own average, rounded and bounded
   * exactly like `detectVariableFrameRate`. `undefined` when the gaps are small.
   */
  static frameRateForMeasuredGaps(longestGapSeconds: number, averageFrameRate: number): number | undefined {
    if (!(longestGapSeconds >= VFR_GAP_SECONDS)) return undefined;
    if (!Number.isFinite(averageFrameRate) || averageFrameRate <= 0) return undefined;
    return Math.min(VFR_MAX_OUTPUT_FPS, Math.max(VFR_MIN_OUTPUT_FPS, Math.round(averageFrameRate)));
  }

  static ffmpegArgs(params: {
    sourcePath: string;
    outDir: string;
    height: number;
    width: number;
    bitrateKbps: number;
    maxrateKbps: number;
    audioKbps: number;
    keyInfoPath?: string;
    /** v2: encrypt each segment with its own IV (its sequence number). See `-hls_flags` below. */
    perSegmentIv?: boolean;
    segmentSeconds: number;
    frameRate: number;
    /** Only for a variable-frame-rate source (`ProbeResult.outputFrameRate`). */
    constantFrameRate?: number;
    threads: number;
  }): string[] {
    const seg = params.segmentSeconds;
    const cfr =
      params.constantFrameRate !== undefined && params.constantFrameRate > 0 && params.constantFrameRate <= 120
        ? params.constantFrameRate
        : undefined;
    const fps = cfr ?? (params.frameRate > 0 && params.frameRate <= 120 ? params.frameRate : 25);
    const gop = Math.max(1, Math.round(seg * fps));

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-nostats',
      // Machine-readable progress on stdout (`out_time_us=...` lines).
      '-progress', 'pipe:1',
      '-y',
      '-i', params.sourcePath,
      // First video stream, first audio stream if there is one. Subtitle and
      // data streams are never carried into the TS.
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-sn', '-dn',
      // Variable-frame-rate source only: an explicit constant output rate at the
      // source's own average (otherwise ffmpeg derives one from a nominal rate
      // such as 90000/1), keeping the GOP below aligned to the segments. Gaps
      // are filled by repeating the last frame (see detectVariableFrameRate).
      ...(cfr ? ['-fps_mode', 'cfr', '-r', String(cfr)] : []),
      // Video: H.264 High 4.1, 8-bit 4:2:0 - what every Android and iOS
      // hardware decoder accepts. `veryfast` is the right trade for lecture
      // content: slower presets buy maybe 8% bitrate for triple the CPU time.
      '-c:v', 'libx264',
      '-profile:v', 'high',
      '-level', '4.1',
      '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast',
      '-crf', '23',
      '-maxrate', `${params.maxrateKbps}k`,
      '-bufsize', `${params.maxrateKbps * 2}k`,
      '-b:v', `${params.bitrateKbps}k`,
      '-vf', `scale=${params.width}:${params.height}:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`,
      // Closed GOP aligned to the segment length, at the SOURCE frame rate, and a
      // keyframe forced on every segment boundary regardless of it.
      '-g', String(gop),
      '-keyint_min', String(gop),
      '-sc_threshold', '0',
      '-force_key_frames', `expr:gte(t,n_forced*${seg})`,
      '-c:a', 'aac',
      '-b:a', `${params.audioKbps}k`,
      '-ac', '2',
      '-ar', '48000',
      '-max_muxing_queue_size', '1024',
      // Variable-frame-rate source only: interleave strictly by timestamp. During
      // a source gap the video encoder emits nothing until the next real frame,
      // and with the default 10 s interleave limit the muxer then writes audio
      // up to 10 s AHEAD of the video: one segment carries ~10 s of audio, the
      // next none (silence after a seek there), and the verifier's demuxer sees
      // only audio in its probe window ("dimensions not set"). 0 = wait for both
      // streams; the cost is buffering one gap's worth of audio.
      ...(cfr ? ['-max_interleave_delta', '0'] : []),
      '-f', 'hls',
      '-hls_time', String(seg),
      '-hls_playlist_type', 'vod',
      '-hls_segment_filename', join(params.outDir, 'seg_%05d.ts'),
      // `periodic_rekey` (v2 only): ffmpeg re-reads the keyinfo for EVERY
      // segment and, with no IV in it, encrypts segment n with IV = n and
      // writes that IV explicitly on a key line before the segment. Without the
      // flag ffmpeg derives the sequence IV ONCE (n = 0) and encrypts the whole
      // rung with it - measured on ffmpeg 9.0.2 by decrypting each segment's
      // first block - so the flag is what makes the IV per segment.
      '-hls_flags', params.perSegmentIv ? 'independent_segments+periodic_rekey' : 'independent_segments',
    ];
    if (params.threads > 0) args.push('-threads', String(params.threads));
    if (params.keyInfoPath) args.push('-hls_key_info_file', params.keyInfoPath);
    args.push(join(params.outDir, 'index.m3u8'));
    return args;
  }

  /** Seconds encoded so far from one line of ffmpeg's `-progress` stream, else null. */
  static parseProgressSeconds(line: string): number | null {
    const m = /^out_time_us=(-?\d+)/.exec(line.trim());
    if (!m) return null;
    const us = Number(m[1]);
    return Number.isFinite(us) && us >= 0 ? us / 1_000_000 : null;
  }

  /**
   * Structural check of a media playlist as ffmpeg wrote it. Returns the
   * segment file names in playlist order and the summed segment duration.
   */
  static inspectMediaPlaylist(text: string): { segments: string[]; totalSeconds: number; complete: boolean } {
    const segments: string[] = [];
    let totalSeconds = 0;
    let complete = false;
    let pendingDuration = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#EXTINF:')) {
        const seconds = Number(line.slice('#EXTINF:'.length).split(',')[0]);
        if (Number.isFinite(seconds)) totalSeconds += seconds;
        pendingDuration = true;
      } else if (line === '#EXT-X-ENDLIST') {
        complete = true;
      } else if (!line.startsWith('#')) {
        if (pendingDuration) segments.push(line);
        pendingDuration = false;
      }
    }
    return { segments, totalSeconds, complete };
  }

  /** Whether a rung's summed segment duration is acceptably close to the source's. */
  static durationMatches(renditionSeconds: number, sourceSeconds: number): boolean {
    const tolerance = Math.max(DURATION_TOLERANCE_SECONDS, sourceSeconds * DURATION_TOLERANCE_RATIO);
    return Math.abs(renditionSeconds - sourceSeconds) <= tolerance;
  }

  /**
   * Rung directories are named by TIER (the short side), so a portrait 720p
   * rung lives in `720p/` although it is 1280 tall; RESOLUTION carries the
   * real dimensions.
   */
  static buildStaticMaster(renditions: { height: number; width: number; bitrateKbps: number }[]): string {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS'];
    for (const r of renditions) {
      const tier = Math.min(r.width, r.height);
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${r.bitrateKbps * 1000},RESOLUTION=${r.width}x${r.height},CODECS="${HLS_CODECS}"`,
      );
      lines.push(`${tier}p/index.m3u8`);
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * Upper bound, in bytes, of the largest rung's segments on disk: the rung
   * is capped at `maxrate` + audio, times the duration, plus TS overhead.
   */
  static largestRungBytes(durationSeconds: number, ladder: number[]): number {
    const heights = ladder.filter((h) => Number.isFinite(h) && h > 0);
    const top = heights.length > 0 ? Math.max(...heights) : 720;
    const rate = HlsTranscoder.rateForTier(top);
    const bytesPerSecond = ((rate.maxrate + rate.audio) * 1000) / 8;
    return Math.ceil(Math.max(0, durationSeconds) * bytesPerSecond * TS_OVERHEAD_MULTIPLIER);
  }

  /**
   * Bytes of scratch a source of `sourceBytes` needs. With a known duration
   * the budget is the source plus the largest rung's ceiling; without one, a
   * source multiple (long lecture sources are small for their length, so the
   * multiple is only a fallback).
   */
  static scratchNeeded(
    sourceBytes: number,
    hint?: { durationSeconds?: number; ladder?: number[] },
  ): number {
    if (hint?.durationSeconds && hint.durationSeconds > 0) {
      return (
        sourceBytes +
        HlsTranscoder.largestRungBytes(hint.durationSeconds, hint.ladder ?? [720]) +
        SCRATCH_FLOOR_BYTES
      );
    }
    return Math.ceil(sourceBytes * SCRATCH_SOURCE_MULTIPLIER) + SCRATCH_FLOOR_BYTES;
  }

  // ---------------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------------

  /** Returns the source size and the reserved budget so later steps can report them. */
  private async assertScratchSpace(
    workDir: string,
    sourceKey: string,
    guardId: string,
    hint: { durationSeconds?: number; ladder?: number[] },
  ): Promise<{ sourceBytes: number; budgetBytes: number }> {
    const size = await this.storage.objectSize('uploads', sourceKey);
    if (size === null) {
      throw new Error(`Source object ${sourceKey} is missing from storage`);
    }
    const budgetBytes = HlsTranscoder.scratchNeeded(size, hint);
    await this.assertFreeSpace(
      workDir,
      budgetBytes,
      `a ${Math.round(size / 1048576)} MB source` +
        (hint.durationSeconds ? ` of ${Math.round(hint.durationSeconds)} s` : ''),
      guardId,
    );
    return { sourceBytes: size, budgetBytes };
  }

  private async assertFreeSpace(workDir: string, needed: number, what: string, guardId?: string): Promise<void> {
    const verdict = await this.guard.assess(workDir, needed, guardId);
    if (verdict.ok) return;
    throw new TranscodeEnvironmentError(
      `Not enough scratch space in ${workDir}: ${formatBytes(verdict.freeBytes)} free, ` +
        `${formatBytes(needed)} needed for ${what}, ${formatBytes(verdict.reservedByOthers)} reserved by other jobs, ` +
        `${formatBytes(verdict.minFreeBytes)} must stay free (short by ${formatBytes(verdict.shortfallBytes)})`,
    );
  }


  private async probe(filePath: string): Promise<ProbeResult> {
    const raw = await this.exec(this.cfg.ffprobePath, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);
    const parsed = JSON.parse(raw) as {
      format?: { duration?: string };
      streams?: {
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        r_frame_rate?: string;
        avg_frame_rate?: string;
        tags?: { rotate?: string };
        side_data_list?: { rotation?: number }[];
      }[];
    };
    const video = parsed.streams?.find((s) => s.codec_type === 'video');
    const audio = parsed.streams?.find((s) => s.codec_type === 'audio');
    if (!video) throw new Error('The uploaded file contains no video stream');

    // avg_frame_rate is the real cadence; r_frame_rate is the container's
    // timebase guess and reads 90000/1 on some screen recordings.
    const parseRate = (value?: string): number | null => {
      if (!value) return null;
      const [num, den] = value.split('/').map(Number);
      if (!num || !den) return null;
      const rate = num / den;
      return Number.isFinite(rate) && rate > 0 && rate <= 120 ? rate : null;
    };
    const frameRate = parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate) ?? 25;

    // A phone recording is often stored landscape with a 90° display matrix
    // (or a legacy `rotate` tag). ffmpeg applies that rotation before the
    // scale filter, so the ladder must be planned on the DISPLAY dimensions.
    const rotation = HlsTranscoder.normaliseRotation(
      video.side_data_list?.find((s) => typeof s.rotation === 'number')?.rotation ?? video.tags?.rotate,
    );
    const codedWidth = video.width ?? 1280;
    const codedHeight = video.height ?? 720;
    const swapped = rotation === 90 || rotation === 270;

    // Variable frame rate: from the header when it says so; otherwise, when the
    // header leaves it open, from the measured frame timestamps.
    let outputFrameRate = HlsTranscoder.detectVariableFrameRate(video.r_frame_rate, video.avg_frame_rate);
    if (outputFrameRate === undefined && HlsTranscoder.needsFrameGapScan(video.r_frame_rate, video.avg_frame_rate)) {
      const gap = await this.measureLongestFrameGap(filePath);
      outputFrameRate = gap === null ? undefined : HlsTranscoder.frameRateForMeasuredGaps(gap, frameRate);
      if (outputFrameRate !== undefined) {
        this.logger.warn(
          `HLS_VFR_GAPS_MEASURED longest gap between video frames ${gap!.toFixed(1)} s ` +
            `(header r=${video.r_frame_rate} avg=${video.avg_frame_rate}): encoding at a constant ${outputFrameRate} fps`,
        );
      }
    }

    return {
      durationSeconds: Number(parsed.format?.duration ?? 0),
      width: swapped ? codedHeight : codedWidth,
      height: swapped ? codedWidth : codedHeight,
      rotation,
      frameRate: Math.round(frameRate * 100) / 100,
      outputFrameRate,
      videoCodec: video.codec_name ?? 'unknown',
      audioCodec: audio?.codec_name ?? 'none',
    };
  }

  /**
   * Reads the video packets' timestamps (no decoding) and returns the longest
   * hole between two frames. `null` when ffprobe could not do it: the source
   * then keeps the encode its header alone would have given it, as before.
   */
  private async measureLongestFrameGap(filePath: string): Promise<number | null> {
    try {
      const seen: number[] = [];
      await this.exec(
        this.cfg.ffprobePath,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', filePath],
        {
          // Streamed: a two-hour lecture has ~200,000 packets.
          onStdoutLine: (line) => {
            const text = line.split(',')[0]?.trim() ?? '';
            const t = Number(text);
            if (text !== '' && Number.isFinite(t)) seen.push(t);
          },
        },
      );
      seen.sort((a, b) => a - b);
      let longest = 0;
      for (let i = 1; i < seen.length; i += 1) longest = Math.max(longest, seen[i]! - seen[i - 1]!);
      return longest;
    } catch (error) {
      // A shutdown, a lost claim or disk pressure stops the job as usual.
      if (error instanceof TranscodeSupersededError || error instanceof TranscodeEnvironmentError) throw error;
      this.logger.warn(`could not measure frame gaps (${(error as Error).message}); using the header rates only`);
      return null;
    }
  }

  /** 0 / 90 / 180 / 270 from a display-matrix rotation (e.g. -90) or a `rotate` tag ("90"). */
  static normaliseRotation(raw: number | string | undefined): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0;
    const r = ((Math.round(n / 90) * 90) % 360 + 360) % 360;
    return r;
  }

  /**
   * ffmpeg's keyinfo format is three lines: the URI written into the playlist,
   * the local path to the key bytes, and the IV. The URI is a placeholder
   * because the real one is injected per session by ManifestService.
   */
  private async writeKeyInfo(workDir: string, videoId: string): Promise<string> {
    const key = ManifestService.deriveContentKey(this.cfg.keyRoot, videoId);
    const iv = ManifestService.deriveIv(videoId);
    const keyPath = join(workDir, 'enc.key');
    const keyInfoPath = join(workDir, 'enc.keyinfo');
    await writeFile(keyPath, key);
    await writeFile(keyInfoPath, HlsTranscoder.keyInfoText(keyPath, iv));
    return keyInfoPath;
  }

  /**
   * v2: this rung's own key, and a keyinfo with NO IV line. Together with
   * `periodic_rekey` (ffmpegArgs `perSegmentIv`) ffmpeg encrypts segment n with
   * IV = n and writes that IV on a key line before it. Both files live in the
   * job's work dir, never in the rung's upload dir.
   */
  private async writeKeyInfoV2(
    workDir: string,
    videoId: string,
    tier: number,
    root: string,
  ): Promise<{ keyInfoPath: string; keyPath: string }> {
    const keyPath = join(workDir, `enc-${tier}.key`);
    const keyInfoPath = join(workDir, `enc-${tier}.keyinfo`);
    await writeFile(keyPath, deriveContentKeyV2(root, videoId, tier));
    await writeFile(keyInfoPath, HlsTranscoder.keyInfoText(keyPath));
    return { keyInfoPath, keyPath };
  }

  /** ffmpeg keyinfo: placeholder URI, key file path, optional IV (pure; unit-tested). */
  static keyInfoText(keyPath: string, iv?: string): string {
    return iv ? `key-placeholder\n${keyPath}\n${iv}\n` : `key-placeholder\n${keyPath}\n`;
  }

  /**
   * The playlist with EVERY key URI pointed at `keyName` (pure; unit-tested).
   * Replacing only the first would leave later key lines (one per segment, as
   * some encoders write) pointing at the placeholder, and verification would
   * fail on a perfectly good rung.
   */
  static pointKeysAt(playlist: string, keyName: string): string {
    return playlist.replace(/URI="[^"]*"/g, `URI="${keyName}"`);
  }

  /**
   * Rejects a rung that must not be served:
   *  - playlist without `#EXT-X-ENDLIST` (ffmpeg was cut off), or listing a
   *    segment that is missing or empty on disk;
   *  - summed segment duration far from the source duration (dropped frames,
   *    a truncated decode);
   *  - any segment that does not demux — and, when encrypted, decrypt — in a
   *    stream-copy pass over the whole rung. Stream copy is I/O-bound (a
   *    2-hour rung takes well under a minute) yet still surfaces a truncated
   *    or garbled TS and a bad AES block, which a decode pass would too.
   */
  private async verifyRendition(outDir: string, probe: ProbeResult, keyPath?: string): Promise<void> {
    const playlistPath = join(outDir, 'index.m3u8');
    const text = await readFile(playlistPath, 'utf8').catch(() => '');
    const playlist = HlsTranscoder.inspectMediaPlaylist(text);
    if (!playlist.complete || playlist.segments.length === 0) {
      throw new TranscodeOutputError(`${outDir}: ffmpeg left an incomplete playlist`);
    }
    for (const name of playlist.segments) {
      const info = await stat(join(outDir, name)).catch(() => null);
      if (!info || info.size === 0) {
        throw new TranscodeOutputError(`${outDir}: segment ${name} is listed but missing or empty`);
      }
    }
    if (probe.durationSeconds > 0 && !HlsTranscoder.durationMatches(playlist.totalSeconds, probe.durationSeconds)) {
      throw new TranscodeOutputError(
        `${outDir}: rendition is ${playlist.totalSeconds.toFixed(1)} s but the source is ` +
          `${probe.durationSeconds.toFixed(1)} s`,
      );
    }

    // A verification copy of the playlist whose key URI points at the local
    // key; ffmpeg's placeholder URI is only ever rewritten by ManifestService.
    // Both files are removed again before the upload step, which also only
    // ever uploads `index.m3u8`.
    const verifyPlaylist = join(outDir, 'verify.m3u8');
    const verifyKey = join(outDir, 'verify.key');
    let input = text;
    if (keyPath) {
      // copyFile fails on the laptop's exFAT scratch (D:); write the bytes instead.
      await writeFile(verifyKey, await readFile(keyPath), { mode: 0o600, flag: 'wx' });
      input = HlsTranscoder.pointKeysAt(text, 'verify.key');
    }
    await writeFile(verifyPlaylist, input);
    try {
      await this.exec(this.cfg.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-nostats',
        '-xerror',
        '-allowed_extensions', 'ALL',
        '-protocol_whitelist', 'file,crypto,data',
        '-i', verifyPlaylist,
        '-map', '0',
        '-c', 'copy',
        '-f', 'null', '-',
      ]);
    } catch (error) {
      if (error instanceof TranscodeEnvironmentError) throw error;
      throw new TranscodeOutputError(`${outDir}: a segment failed to demux/decrypt (${(error as Error).message})`);
    } finally {
      await rm(verifyPlaylist, { force: true }).catch(() => undefined);
      await rm(verifyKey, { force: true }).catch(() => undefined);
    }
  }

  /** A field only so a test can shorten the pauses. */
  protected outputRetryBaseDelayMs = OUTPUT_UPLOAD_BASE_DELAY_MS;

  private uploadWithRetry<T>(objectKey: string, work: () => Promise<T>): Promise<T> {
    return withOutputRetry(`upload of ${objectKey}`, work, {
      baseDelayMs: this.outputRetryBaseDelayMs,
      onRetry: (message) => this.logger.warn(message),
    });
  }

  private async uploadRendition(
    outDir: string,
    hlsPrefix: string,
    height: number,
  ): Promise<{
    totalBytes: number;
    playlistBytes: number;
    segmentCount: number;
    firstSegment: { key: string; bytes: number } | null;
    lastSegment: { key: string; bytes: number } | null;
  }> {
    const files = await readdir(outDir);
    let totalBytes = 0;

    // Segments first, playlist last: a player that fetches the playlist the
    // instant it appears must not 404 on a segment that is still uploading.
    const segments = files.filter((f) => f.endsWith('.ts')).sort();
    const sizes = new Map<string, number>();

    let next = 0;
    const worker = async () => {
      while (next < segments.length) {
        // A superseded attempt stops writing to the shared hls/<id>/ keys at once.
        this.throwIfSuperseded();
        const file = segments[next++]!;
        const path = join(outDir, file);
        const info = await stat(path);
        totalBytes += info.size;
        sizes.set(file, info.size);
        const objectKey = `${hlsPrefix}${height}p/${file}`;
        await this.uploadWithRetry(objectKey, () =>
          this.storage.putFile({ bucket: 'media', objectKey, filePath: path, contentType: 'video/mp2t' }),
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, segments.length) }, worker));

    this.throwIfSuperseded();
    const playlistKey = `${hlsPrefix}${height}p/index.m3u8`;
    const body = await readFile(join(outDir, 'index.m3u8'));
    await this.uploadWithRetry(playlistKey, () =>
      this.storage.putObject({
        bucket: 'media',
        objectKey: playlistKey,
        body,
        contentType: 'application/vnd.apple.mpegurl',
        cacheControl: 'no-store',
      }),
    );

    // Read-after-write check on the objects a player touches first and last:
    // the playlist, the first and the last segment. A truncated multipart or a
    // silently failed PUT shows up here as a size mismatch instead of as a
    // student's "video stopped at 1:32:00".
    const probeKeys: [string, number][] = [[playlistKey, body.length]];
    if (segments.length > 0) {
      const first = segments[0]!;
      const last = segments[segments.length - 1]!;
      probeKeys.push([`${hlsPrefix}${height}p/${first}`, sizes.get(first)!]);
      if (last !== first) probeKeys.push([`${hlsPrefix}${height}p/${last}`, sizes.get(last)!]);
    }
    for (const [key, expected] of probeKeys) {
      // `objectSize` answers null for "could not ask" as well as "not there".
      // One unanswered HEAD must not condemn a finished ladder, so a mismatch
      // is looked at again before it is believed.
      let stored = await this.storage.objectSize('media', key);
      for (let look = 1; stored !== expected && look < OUTPUT_VERIFY_LOOKS; look += 1) {
        await new Promise((resolve) => setTimeout(resolve, this.outputRetryBaseDelayMs * look));
        stored = await this.storage.objectSize('media', key);
      }
      if (stored !== expected) {
        throw new TranscodeOutputError(
          `${key}: stored ${stored ?? 'nothing'} but ${expected} bytes were uploaded`,
        );
      }
    }
    const seg = (f: string | undefined) => (f ? { key: `${hlsPrefix}${height}p/${f}`, bytes: sizes.get(f)! } : null);
    return {
      totalBytes,
      playlistBytes: body.length,
      segmentCount: segments.length,
      firstSegment: seg(segments[0]),
      lastSegment: seg(segments[segments.length - 1]),
    };
  }

  private async extractThumbnail(
    sourcePath: string,
    workDir: string,
    videoId: string,
    durationSeconds: number,
  ): Promise<string | undefined> {
    try {
      // 10% in, so the frame isn't a black intro or a title card.
      const at = Math.max(1, Math.min(durationSeconds * 0.1, durationSeconds - 1));
      const outPath = join(workDir, 'poster.jpg');
      await this.exec(this.cfg.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', at.toFixed(2),
        '-i', sourcePath,
        '-map', '0:v:0',
        '-frames:v', '1',
        '-vf', 'scale=1280:-2',
        '-q:v', '4',
        outPath,
      ]);
      const key = StorageService.keys.videoThumbnail(videoId);
      await this.storage.putFile({
        bucket: 'media',
        objectKey: key,
        filePath: outPath,
        contentType: 'image/jpeg',
      });
      return key;
    } catch (e) {
      // A missing poster is cosmetic; never fail the whole transcode for it.
      this.logger.warn(`thumbnail extraction failed for ${videoId}: ${(e as Error).message}`);
      return undefined;
    }
  }

  private exec(
    command: string,
    args: string[],
    options?: { onStdoutLine?: (line: string) => void },
  ): Promise<string> {
    // Outside run() (tests, tools) a throwaway context stands in for the run.
    const run: RunContext = this.runScope.getStore() ?? { videoId: '', children: new Set(), aborting: null, superseded: null };
    if (this.stopping) {
      return Promise.reject(new TranscodeInterruptedError('the worker is shutting down'));
    }
    if (run.superseded) {
      return Promise.reject(new TranscodeSupersededError(run.superseded));
    }
    if (run.aborting) {
      return Promise.reject(new TranscodeDiskPressureError(run.aborting));
    }
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.children.add(child);
      run.children.add(child);
      let stdout = '';
      let stderr = '';
      let partialLine = '';

      child.stdout.on('data', (chunk) => {
        if (options?.onStdoutLine) {
          // Streamed consumer (ffmpeg progress): never accumulate, a 2-hour
          // encode emits several MB of progress lines.
          partialLine += chunk.toString();
          const lines = partialLine.split('\n');
          partialLine = lines.pop() ?? '';
          for (const line of lines) options.onStdoutLine(line);
          return;
        }
        stdout += chunk.toString();
        // Guard against a pathological command flooding memory.
        if (stdout.length > 5_000_000) child.kill('SIGKILL');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000);
      });

      child.on('error', (e) => {
        this.children.delete(child);
        run.children.delete(child);
        const code = (e as NodeJS.ErrnoException).code;
        reject(
          code === 'ENOENT'
            ? new TranscodeEnvironmentError(`${command} is not installed on this worker`)
            : new Error(`${command} could not be started: ${e.message}`),
        );
      });

      child.on('close', (code, signal) => {
        this.children.delete(child);
        run.children.delete(child);
        if (this.stopping) {
          reject(new TranscodeInterruptedError(`${command} was stopped by a worker shutdown`));
        } else if (run.superseded) {
          reject(new TranscodeSupersededError(`${command} was stopped: ${run.superseded}`));
        } else if (run.aborting) {
          reject(new TranscodeDiskPressureError(`${command} was stopped: ${run.aborting}`));
        } else if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`${command} exited with ${code ?? signal}: ${stderr.slice(-2000)}`));
        }
      });
    });
  }
}
