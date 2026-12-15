import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VideoStatus } from '@prisma/client';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type { VideoConfig } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { deriveRedgeTrackKey } from '../../modules/playback/redge-keys';
import { StorageService } from '../../modules/storage/storage.service';
import { redgePrivateUploadFilter, redgePrivateUploadScope } from '../../modules/videos/redge-private-upload';
import { redgeJobId, settleFailedRedgeUpload, type RedgeJob } from '../../modules/videos/redge-upload-queue.service';
import { QUEUE_NAMES } from '../queue.constants';
import { packageRedgeDash } from './redge-packaging';
import { publishRedgeGeneration } from './redge-publication';
import { readCheckpointHeights, verifyRedgeCheckpoint } from './redge-checkpoint';
import { planRedgeRemux, prepareRedgeTracksFromHls, redgeRemuxAllowed, RedgeRemuxIneligible, type RemuxPlan, type RemuxVideo } from './redge-remux';
import { redgeEncodeStageBudget, redgePackageStageBudget, redgeRemuxStageBudget, redgeResumeBudget } from './redge-scratch';
import { prepareRedgeTracks } from './redge-source';
import { ScratchGuard } from './scratch-guard';

const MOBILE_WAIT_RECHECK_MS = 2 * 60_000;
const MOBILE_WAIT_MAX_MS = 6 * 3600_000;

@Processor(QUEUE_NAMES.redgeVideo, { concurrency: 1, lockDuration: 120_000, maxStalledCount: 2 })
export class RedgeVideoProcessor extends WorkerHost {
  private readonly logger = new Logger(RedgeVideoProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly scratch: ScratchGuard,
  ) { super(); }

  onApplicationBootstrap(): void {
    void this.cleanPublishedCheckpoints().catch(() => {
      this.logger.warn('Could not scan Redge scratch for published checkpoints');
    });
  }

  async cleanPublishedCheckpoints(): Promise<void> {
    const base = this.scratchRoot();
    const entries = await readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}-ready$/.test(entry.name)) continue;
      const id = entry.name.slice(0, -'-ready'.length);
      try {
        const asset = await this.prisma.redgeDashAsset.findUnique({
          where: { id },
          select: { id: true, status: true, publishedAt: true, videoId: true, objectPrefix: true, heights: true },
        });
        if (asset?.status === 'READY' && asset.publishedAt) await this.cleanPublishedCheckpoint(asset);
      } catch {
        this.logger.warn('Could not verify Redge scratch cleanup for generation ' + id);
      }
    }
  }

  private scratchRoot(): string {
    return resolve(this.config.getOrThrow<VideoConfig>('video').workDir, 'redge');
  }

  private async cleanPublishedCheckpoint(asset: {
    id: string; videoId: string; objectPrefix: string; heights: number[];
  }): Promise<void> {
    const directory = join(this.scratchRoot(), asset.id + '-ready');
    const local = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!local || asset.objectPrefix !== 'dash/' + asset.videoId + '/' + asset.id ||
        !asset.heights.includes(480) || new Set(asset.heights).size !== asset.heights.length ||
        asset.heights.some((height) => height !== 480 && height !== 720)) return;
    const tracks = ['audio.mp4', ...asset.heights.map((height) => 'video-' + height + '.mp4')];
    const names = ['manifest.mpd', ...tracks];
    if (local.some((entry) => !entry.isFile() || (!names.includes(entry.name) && entry.name !== 'tracks.json'))) return;

    const sizes = new Map(await Promise.all(names.map(async (name) => [
      name, await this.storage.objectSizeStrict('media', asset.objectPrefix + '/' + name),
    ] as const)));
    if (names.some((name) => !sizes.get(name)) || sizes.get('manifest.mpd')! > 256 * 1024) return;
    const manifest = await this.storage.getObjectBuffer('media', asset.objectPrefix + '/manifest.mpd');
    const xml = manifest.toString('utf8');
    const referenced = Array.from(xml.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g), ([, name]) => name);
    if (manifest.length !== sizes.get('manifest.mpd') || !/<MPD\b[^>]*\btype="static"/.test(xml) ||
        referenced.length !== tracks.length || tracks.some((track) => !referenced.includes(track))) return;
    for (const entry of local) {
      if (entry.name === 'tracks.json') continue;
      const name = entry.name;
      const file = await open(join(directory, name), 'r');
      try {
        const size = sizes.get(name)!;
        if ((await file.stat()).size !== size) return;
        const localBytes = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
        for (let offset = 0; offset < size; offset += localBytes.length) {
          const length = Math.min(localBytes.length, size - offset);
          const { bytesRead } = await file.read(localBytes, 0, length, offset);
          const remote = name === 'manifest.mpd' ? manifest : (await this.storage.getObjectRange(
            'media', asset.objectPrefix + '/' + name, 'bytes=' + offset + '-' + (offset + length - 1),
          )).body;
          if (bytesRead !== length || !remote.equals(localBytes.subarray(0, length))) return;
        }
      } finally {
        await file.close();
      }
    }

    await this.removeScratch(directory, asset.id);
  }

  private async removeScratch(directory: string, generationId: string): Promise<void> {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      this.logger.warn('Could not remove Redge scratch for generation ' + generationId +
        ' (' + ((error as NodeJS.ErrnoException).code ?? 'unknown error') + ')');
    }
  }

  async process(job: Job<RedgeJob>, token?: string) {
    const { generationId, retryNumber = 0 } = job.data;
    const enabled = this.config.get('REDGE_AUTO_PROCESS') === 'true' || this.config.get('REDGE_MANUAL_PROCESS') === 'true';
    const scope = enabled ? undefined : redgePrivateUploadScope(this.config.get('REDGE_PRIVATE_AUTO_UPLOAD'));
    if ((!enabled && !scope) || !/^[\da-f]{64}$/.test(generationId) || (!Number.isSafeInteger(retryNumber) || retryNumber < 0 || job.id !== redgeJobId(generationId, retryNumber))) {
      throw new UnrecoverableError('Redge worker is disabled or its intent is invalid');
    }
    const asset = await this.prisma.redgeDashAsset.findUnique({
      where: { id: generationId },
      include: { video: { select: { sourceKey: true, sourceSizeBytes: true, durationSeconds: true, deletedAt: true, status: true } } },
    });
    if (!asset || (asset.retryNumber ?? 0) !== retryNumber || asset.status === 'FAILED') return;
    if (scope && (asset.videoId !== scope.videoId || !asset.sourceKey || !await this.prisma.video.findFirst({
      where: { ...redgePrivateUploadFilter(scope), sourceKey: asset.sourceKey },
      select: { id: true },
    }))) throw new UnrecoverableError('Redge job is outside the active private upload scope');
    const publishVideoReadiness = () => this.prisma.video.updateMany({
      where: {
        id: asset.videoId, sourceKey: asset.sourceKey, drmProvider: 'redge', deletedAt: null,
        status: { in: [VideoStatus.UPLOADING, VideoStatus.QUEUED, VideoStatus.PROCESSING, VideoStatus.FAILED] },
      },
      data: { status: VideoStatus.READY },
    });
    if (asset.status === 'READY') {
      await publishVideoReadiness();
      if (asset.publishedAt) {
        await this.cleanPublishedCheckpoint(asset).catch(() => {
          this.logger.warn('Could not verify Redge scratch cleanup for generation ' + generationId);
        });
      }
      return;
    }
    const fail = async () => {
      await this.prisma.redgeDashAsset.updateMany({
        where: { id: asset.id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'FAILED' },
      });
      await settleFailedRedgeUpload(this.prisma, asset.id);
    };
    const sourceKey = asset.sourceKey;
    if (!sourceKey || asset.video.sourceKey !== sourceKey || asset.video.deletedAt || asset.video.status === VideoStatus.ARCHIVED) {
      await fail();
      throw new UnrecoverableError('Source revision is no longer available');
    }

    const cfg = this.config.getOrThrow<VideoConfig>('video');
    const packager = this.config.get<string>('REDGE_PACKAGER_PATH');
    const root = this.config.get<string>(`REDGE_KEY_ROOT_${asset.rootId.toUpperCase()}`) ?? '';
    // A generation keeps the root it was created under. A worker missing that
    // root must not claim it: retrying later on a correctly configured worker
    // is safe, while failing it would strand an otherwise valid generation.
    if (!root) throw new Error(`Redge key root "${asset.rootId}" is not configured on this worker`);
    if (await this.shouldWaitForMobile(job, asset.videoId, sourceKey)) {
      this.logger.log({ event: 'redge_waiting_for_mobile', generationId, videoId: asset.videoId });
      // Not an attempt: BullMQ puts the same job back, due later.
      await job.moveToDelayed(Date.now() + MOBILE_WAIT_RECHECK_MS, token);
      throw new DelayedError();
    }
    const claimed = await this.prisma.redgeDashAsset.updateMany({
      where: { id: asset.id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'PROCESSING' },
    });
    if (claimed.count !== 1) return;

    const base = this.scratchRoot();
    const checkpoint = join(base, asset.id + '-ready');
    let stage = 'preflight';
    let attempt: string | undefined;
    let release: (() => Promise<void>) | undefined;
    let stopWatch: (() => void) | undefined;
    const reserve = async (budget: number) => {
      await release?.();
      release = undefined;
      if (!(await this.scratch.assess(base, budget, 'redge-' + asset.id)).ok) throw new Error('Redge scratch capacity is insufficient');
      release = await this.scratch.reserve('redge-' + asset.id, budget);
    };
    try {
      if (!packager || !isAbsolute(packager)) throw new Error('Redge packager is not configured');
      const key = (track: 'audio' | '480' | '720') => deriveRedgeTrackKey(root, asset.videoId, asset.id, track);
      const audioKey = key('audio');
      await mkdir(base, { recursive: true, mode: 0o700 });
      const sourceBytes = await this.storage.objectSizeStrict('uploads', sourceKey);
      if (!sourceBytes || (asset.video.sourceSizeBytes && BigInt(sourceBytes) !== asset.video.sourceSizeBytes)) {
        await fail();
        throw new UnrecoverableError('Source object is missing or changed');
      }
      const abort = new AbortController();

      // A finished package is looked for FIRST: publishing it needs one
      // readback object of space, not a fresh job's budget.
      let heights = await readCheckpointHeights(checkpoint);
      if (heights) {
        stage = 'checkpoint verification';
        const sizes = await verifyRedgeCheckpoint(checkpoint, heights, (track) => key(track));
        await reserve(redgeResumeBudget(sizes));
        this.logger.log({ event: 'redge_checkpoint_resume', generationId, videoId: asset.videoId });
      } else {
        let plan: RemuxPlan | null = null;
        let snapshot: Awaited<ReturnType<RedgeVideoProcessor['remuxSnapshot']>> = null;
        if (redgeRemuxAllowed(this.config, asset.videoId)) {
          snapshot = await this.remuxSnapshot(asset.videoId);
          try {
            if (!snapshot) throw new RedgeRemuxIneligible('video unavailable');
            // The HLS must come from this generation's source revision.
            if (snapshot.video.sourceKey !== sourceKey) throw new RedgeRemuxIneligible('source revision changed');
            plan = planRedgeRemux(snapshot.video);
          } catch (error) {
            if (!(error instanceof RedgeRemuxIneligible)) throw error;
            this.logger.log({ event: 'redge_remux_skipped', generationId, videoId: asset.videoId, reason: error.reason });
          }
        }
        stopWatch = this.scratch.watch(base, () => abort.abort());
        let prepared: { audioPath: string; renditions: { height: 480 | 720; path: string }[] } | undefined;
        if (plan) {
          await reserve(redgeRemuxStageBudget(plan.hlsBytes));
          attempt = await mkdtemp(join(base, 'attempt-'));
          stage = 'HLS remux';
          try {
            prepared = await prepareRedgeTracksFromHls({
              video: snapshot!.video, plan, directory: attempt, storage: this.storage,
              hlsKeyRoots: cfg.keyRoots, ffmpeg: cfg.ffmpegPath, ffprobe: cfg.ffprobePath, signal: abort.signal,
            });
            // The mobile pipeline must not have re-encoded or re-keyed the HLS while it was read.
            const after = await this.remuxSnapshot(asset.videoId);
            if (!after || after.mark !== snapshot!.mark) throw new RedgeRemuxIneligible('mobile HLS changed during remux');
            this.logger.log({ event: 'redge_remux_prepared', generationId, videoId: asset.videoId, heights: plan.heights });
          } catch (error) {
            if (!(error instanceof RedgeRemuxIneligible) || abort.signal.aborted) throw error;
            this.logger.warn({ event: 'redge_remux_fallback', generationId, videoId: asset.videoId, reason: error.reason });
            await rm(attempt, { recursive: true, force: true });
            attempt = undefined;
            prepared = undefined;
          }
        }
        if (!prepared) {
          await reserve(redgeEncodeStageBudget(sourceBytes, asset.video.durationSeconds));
          attempt = await mkdtemp(join(base, 'attempt-'));
          const source = join(attempt, 'source');
          stage = 'source download';
          await this.storage.downloadToFile('uploads', sourceKey, source);
          abort.signal.throwIfAborted();
          stage = 'source preparation';
          prepared = await prepareRedgeTracks({ source, directory: attempt, ffmpeg: cfg.ffmpegPath, ffprobe: cfg.ffprobePath, signal: abort.signal });
          await rm(source, { force: true });
        }
        abort.signal.throwIfAborted();
        // Second stage, sized from the real prepared files.
        const preparedSizes = await Promise.all([prepared.audioPath, ...prepared.renditions.map(({ path }) => path)]
          .map(async (path) => (await stat(path)).size));
        await reserve(redgePackageStageBudget(preparedSizes));
        stage = 'DASH packaging';
        const output = await packageRedgeDash({
          packager, scratchRoot: attempt!, signal: abort.signal,
          tracks: [{ track: 'audio', input: prepared.audioPath, key: audioKey }, ...prepared.renditions.map(({ height, path }) => {
            const track = height === 480 ? '480' : '720';
            return { track, input: path, key: key(track) } as const;
          })],
        });
        heights = prepared.renditions.map(({ height }) => height);
        await writeFile(join(output.directory, 'tracks.json'), JSON.stringify(heights), { flag: 'wx', mode: 0o600 });
        await rename(output.directory, checkpoint);
        await rm(attempt!, { recursive: true, force: true });
        attempt = undefined;
      }
      abort.signal.throwIfAborted();
      stage = 'publication';
      await publishRedgeGeneration({ videoId: asset.videoId, generationId, sourceKey, directory: checkpoint, heights },
        this.storage, this.prisma.redgeDashAsset);
      await this.removeScratch(checkpoint, generationId);
      await publishVideoReadiness();
    } catch (error) {
      if (error instanceof UnrecoverableError) throw error;
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) await fail();
      const detail = error instanceof Error && [
        'Redge Packager did not complete',
        'Unexpected DASH manifest structure',
        'DASH manifest key IDs do not match the generation',
        'Invalid encrypted DASH object',
        'Redge checkpoint does not match the generation',
        'Redge scratch capacity is insufficient',
      ].includes(error.message) ? ' (' + error.message + ')' : '';
      throw new Error('Redge DASH processing failed during ' + stage + detail);
    } finally {
      stopWatch?.();
      await release?.().catch(() => undefined);
      if (attempt) await this.removeScratch(attempt, generationId);
    }
  }

  /**
   * A new upload reaches this queue before its mobile HLS exists. Starting then
   * would always take the full encode, so wait for the fast path while the
   * mobile pipeline is still working on this very file. Bounded: a paused or
   * stuck mobile queue ends in the normal encode.
   */
  private async shouldWaitForMobile(job: Job<RedgeJob>, videoId: string, sourceKey: string): Promise<boolean> {
    if (!redgeRemuxAllowed(this.config, videoId) || !(Date.now() - job.timestamp < MOBILE_WAIT_MAX_MS)) return false;
    const video = await this.prisma.video.findFirst({
      where: { id: videoId, sourceKey, deletedAt: null, mobileStatus: { in: ['QUEUED', 'PROCESSING'] } },
      select: { id: true },
    });
    return video !== null;
  }

  /** The mobile HLS state a remux reads; `mark` changes whenever the mobile pipeline rewrites or re-keys it. */
  private async remuxSnapshot(videoId: string): Promise<{ video: RemuxVideo & { sourceKey: string | null }; mark: string } | null> {
    const row = await this.prisma.video.findFirst({
      where: { id: videoId, deletedAt: null },
      select: {
        id: true, height: true, durationSeconds: true, encryptionKeyId: true, hlsPrefix: true, mobileStatus: true,
        mobileProcessedAt: true, mobileGeneration: true, sourceKey: true,
        renditions: { select: { height: true, width: true, playlistKey: true, sizeBytes: true } },
      },
    });
    if (!row) return null;
    const mark = JSON.stringify([row.sourceKey, row.encryptionKeyId, row.hlsPrefix, row.mobileStatus,
      row.mobileProcessedAt?.toISOString() ?? null, row.mobileGeneration,
      row.renditions.map((r) => [r.height, r.width, r.playlistKey, String(r.sizeBytes)]).sort()]);
    return { video: row, mark };
  }
}
