import { execFile } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { deriveContentKeyV1, deriveContentKeyV2, parseEncryptionKeyId } from '../../modules/playback/hls-keys';
import type { StorageService } from '../../modules/storage/storage.service';

/**
 * Fast Redge preparation: reuse the lecture's existing, already-encoded mobile
 * HLS renditions instead of re-encoding the original source.
 *
 * The mobile HLS (AES-128, v1 or v2 keys) is decrypted inside private worker
 * scratch and STREAM-COPIED into the same per-track MP4 inputs that
 * `prepareRedgeTracks` produces. Packaging, CENC keys, generation identity,
 * publication and READY are unchanged: only where the clear inputs come from
 * differs. Measured 2026-12-09/10 on real lectures: decoded frames and audio
 * identical to the mobile HLS; ~12 CPU-seconds for 888 s of video instead of
 * ~5,200 for a re-encode; real Redge Widevine playback passed in Chrome and Edge.
 *
 * Anything this path cannot prove is safe raises `RedgeRemuxIneligible`, and
 * the caller falls back to the normal encode path for the same generation.
 */
export class RedgeRemuxIneligible extends Error {
  constructor(readonly reason: string) {
    super('Redge remux not applicable: ' + reason);
  }
}

type Height = 480 | 720;
export type RemuxRendition = { height: number; width: number; playlistKey: string; sizeBytes: bigint | number | null };
export type RemuxVideo = {
  id: string;
  height: number | null;
  durationSeconds: number;
  encryptionKeyId: string | null;
  hlsPrefix: string | null;
  mobileStatus: string;
  renditions: readonly RemuxRendition[];
};
export type RemuxPlan = {
  heights: Height[];
  rungs: { height: Height; playlistKey: string; sizeBytes: number }[];
  hlsBytes: number;
};

/** The rung's tier is its SHORT side, as for v2 HLS keys (some legacy rows store width/height swapped). */
export const rungTier = (r: { height: number; width: number }) => Math.min(r.height, r.width || r.height);

/** Same ladder rule as `planRedgeTracks`: 720 is produced only for a source at least 720 high. */
export function redgeLadder(sourceHeight: number): Height[] {
  return sourceHeight >= 720 ? [480, 720] : [480];
}

/** Pure eligibility check from the database row. Never touches storage. */
export function planRedgeRemux(video: RemuxVideo): RemuxPlan {
  if (video.mobileStatus !== 'READY') throw new RedgeRemuxIneligible('mobile HLS is not READY');
  if (!parseEncryptionKeyId(video.encryptionKeyId, video.id)) throw new RedgeRemuxIneligible('unrecognised HLS key id');
  // `hls/<id>/` or a resumable-pipeline generation under it, e.g. `hls/<id>/generations/p1g1/`.
  const prefix = video.hlsPrefix ?? '';
  if (!prefix.startsWith(`hls/${video.id}/`) || !prefix.endsWith('/') || prefix.includes('..') || !/^[\w/.-]+$/.test(prefix)) {
    throw new RedgeRemuxIneligible('unexpected HLS prefix');
  }
  if (!video.height || !Number.isSafeInteger(video.height) || video.durationSeconds <= 0) {
    throw new RedgeRemuxIneligible('source dimensions or duration unknown');
  }
  const heights = redgeLadder(video.height);
  const rungs = heights.map((height) => {
    const matches = video.renditions.filter((r) => rungTier(r) === height);
    if (matches.length !== 1) throw new RedgeRemuxIneligible(`no unique ${height} rendition`);
    const [r] = matches;
    if (!r.playlistKey.startsWith(prefix) || !/^[\w/.-]+\.m3u8$/.test(r.playlistKey) || r.playlistKey.includes('..')) {
      throw new RedgeRemuxIneligible('unexpected playlist key');
    }
    return { height, playlistKey: r.playlistKey, sizeBytes: Number(r.sizeBytes ?? 0) };
  });
  if (rungs.some((r) => !(r.sizeBytes > 0))) throw new RedgeRemuxIneligible('rendition size unknown');
  return { heights, rungs, hlsBytes: rungs.reduce((sum, r) => sum + r.sizeBytes, 0) };
}

/**
 * Parses a mobile media playlist strictly: VOD, AES-128 only, relative `.ts`
 * segment names in the same directory. Returns the segments and a copy whose
 * key URIs point at `keyPath` (a private local file). IVs are kept exactly as
 * the playlist states them, which is what every player does.
 */
export function localizeMediaPlaylist(text: string, keyPath: string): { segments: string[]; local: string } {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '#EXTM3U' || !lines.includes('#EXT-X-ENDLIST') || lines.some((l) => l.startsWith('#EXT-X-MAP'))) {
    throw new RedgeRemuxIneligible('playlist is not a complete TS VOD playlist');
  }
  const segments: string[] = [];
  let keyed = false;
  const local = lines.map((line) => {
    if (line.startsWith('#EXT-X-KEY:')) {
      if (!/^#EXT-X-KEY:METHOD=AES-128,URI="[^"]+"(,IV=0x[0-9a-fA-F]{32})?$/.test(line)) {
        throw new RedgeRemuxIneligible('unsupported HLS key line');
      }
      keyed = true;
      return line.replace(/URI="[^"]+"/, `URI="${keyPath}"`);
    }
    if (line && !line.startsWith('#')) {
      if (!/^[\w.-]+\.ts$/.test(line) || line.startsWith('.')) throw new RedgeRemuxIneligible('unexpected segment name');
      if (!keyed) throw new RedgeRemuxIneligible('segment precedes its key');
      segments.push(line);
    }
    return line;
  }).join('\n');
  if (!segments.length) throw new RedgeRemuxIneligible('playlist has no segments');
  return { segments, local };
}

const run = promisify(execFile);

/**
 * Downloads, decrypts and stream-copies the planned rungs into
 * `<directory>/input-<height>.mp4` and `<directory>/input-audio.mp4`.
 * HLS segments and the local key files are deleted before returning.
 */
export async function prepareRedgeTracksFromHls(options: {
  video: RemuxVideo;
  plan: RemuxPlan;
  directory: string;
  storage: Pick<StorageService, 'getObjectBuffer' | 'downloadToFile'>;
  hlsKeyRoots: Record<string, string>;
  ffmpeg: string;
  ffprobe: string;
  signal?: AbortSignal;
  concurrency?: number;
}) {
  const { video, plan, directory, storage, signal } = options;
  const parsed = parseEncryptionKeyId(video.encryptionKeyId, video.id);
  if (!parsed) throw new RedgeRemuxIneligible('unrecognised HLS key id');
  const root = options.hlsKeyRoots[parsed.version === 2 ? parsed.rootId : 'r1'];
  if (!root) throw new RedgeRemuxIneligible('HLS key root unavailable');
  const hlsDir = join(directory, 'hls');
  const renditions: { height: Height; path: string }[] = [];
  try {
    for (const rung of plan.rungs) {
      const dir = join(hlsDir, String(rung.height));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const keyPath = join(dir, 'key.bin');
      await writeFile(keyPath, parsed.version === 2 ? deriveContentKeyV2(root, video.id, rung.height) : deriveContentKeyV1(root, video.id),
        { mode: 0o600, flag: 'wx' });
      const playlist = (await storage.getObjectBuffer('media', rung.playlistKey)).toString('utf8');
      const { segments, local } = localizeMediaPlaylist(playlist, keyPath);
      const base = rung.playlistKey.slice(0, rung.playlistKey.lastIndexOf('/') + 1);
      const queue = [...segments];
      await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 6) }, async () => {
        for (let name = queue.shift(); name; name = queue.shift()) {
          signal?.throwIfAborted();
          await storage.downloadToFile('media', base + name, join(dir, name));
        }
      }));
      await writeFile(join(dir, 'local.m3u8'), local, { mode: 0o600 });
    }
    // A local decrypt/demux/probe failure is a property of this HLS, not a
    // transient fault: fall back to the encode path instead of retrying it.
    const local = async <T>(work: Promise<T>, what: string): Promise<T> => {
      try {
        return await work;
      } catch (error) {
        if (signal?.aborted || error instanceof RedgeRemuxIneligible) throw error;
        throw new RedgeRemuxIneligible(`${what} failed`);
      }
    };
    const ffmpeg = (input: string, args: string[]) => local(run(options.ffmpeg, [
      '-nostdin', '-v', 'error', '-n', '-allowed_extensions', 'ALL', '-protocol_whitelist', 'file,crypto',
      '-i', input, ...args,
    ], { signal, timeout: 60 * 60_000, maxBuffer: 1024 * 1024 }), 'HLS decrypt/demux');
    for (const rung of plan.rungs) {
      const path = join(directory, `input-${rung.height}.mp4`);
      await ffmpeg(join(hlsDir, String(rung.height), 'local.m3u8'), ['-map', '0:v:0', '-an', '-c', 'copy', path]);
      renditions.push({ height: rung.height, path });
    }
    const audioPath = join(directory, 'input-audio.mp4');
    const top = plan.rungs[plan.rungs.length - 1].height;
    await ffmpeg(join(hlsDir, String(top), 'local.m3u8'), ['-map', '0:a:0', '-vn', '-c', 'copy', audioPath]);

    // Codec and duration gate: anything unexpected goes to the encode path.
    const probe = async (path: string) => JSON.parse((await local(run(options.ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height,width:format=duration', '-of', 'json', path,
    ], { signal, timeout: 5 * 60_000, maxBuffer: 1024 * 1024 }), 'remux probe')).stdout) as {
      streams: { codec_type: string; codec_name: string; height?: number; width?: number }[]; format?: { duration?: string };
    };
    for (const { height, path } of renditions) {
      const info = await probe(path);
      const v = info.streams.find((s) => s.codec_type === 'video');
      const duration = Number(info.format?.duration);
      if (v?.codec_name !== 'h264' || info.streams.length !== 1 || Math.min(v.height ?? 0, v.width ?? 0) !== height) {
        throw new RedgeRemuxIneligible(`unexpected ${height} video stream`);
      }
      if (!Number.isFinite(duration) || Math.abs(duration - video.durationSeconds) > 2) {
        throw new RedgeRemuxIneligible(`${height} duration differs from the source`);
      }
    }
    const audio = await probe(audioPath);
    if (audio.streams.length !== 1 || audio.streams[0].codec_name !== 'aac' ||
        Math.abs(Number(audio.format?.duration) - video.durationSeconds) > 2) {
      throw new RedgeRemuxIneligible('unexpected audio stream');
    }
    for (const { path } of [...renditions, { path: audioPath }]) {
      if (!((await stat(path)).size > 0)) throw new RedgeRemuxIneligible('empty remuxed track');
    }
    return { audioPath, renditions };
  } finally {
    await rm(hlsDir, { recursive: true, force: true });
  }
}

/**
 * Remux is OFF unless configured. REDGE_REMUX_MODE=allowlist enables it only
 * for the comma-separated REDGE_REMUX_VIDEO_IDS; =on enables it for every
 * eligible video. Anything else (including unset) keeps the encode path.
 */
export function redgeRemuxAllowed(config: { get<T = string>(name: string): T | undefined }, videoId: string): boolean {
  const mode = config.get<string>('REDGE_REMUX_MODE');
  if (mode === 'on') return true;
  if (mode !== 'allowlist') return false;
  return (config.get<string>('REDGE_REMUX_VIDEO_IDS') ?? '').split(',').map((id) => id.trim()).includes(videoId);
}
