import { DelayedError } from 'bullmq';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.mock('../../src/jobs/processors/redge-source', () => ({ prepareRedgeTracks: jest.fn() }));
jest.mock('../../src/jobs/processors/redge-packaging', () => ({ packageRedgeDash: jest.fn() }));
jest.mock('../../src/jobs/processors/redge-publication', () => ({ publishRedgeGeneration: jest.fn() }));
jest.mock('../../src/jobs/processors/redge-remux', () => ({
  ...jest.requireActual('../../src/jobs/processors/redge-remux'),
  prepareRedgeTracksFromHls: jest.fn(),
}));

import { packageRedgeDash } from '../../src/jobs/processors/redge-packaging';
import { publishRedgeGeneration } from '../../src/jobs/processors/redge-publication';
import { prepareRedgeTracksFromHls, RedgeRemuxIneligible } from '../../src/jobs/processors/redge-remux';
import { prepareRedgeTracks } from '../../src/jobs/processors/redge-source';
import { RedgeVideoProcessor } from '../../src/jobs/processors/redge-video.processor';
import { deriveRedgeTrackKey, type RedgeTrack } from '../../src/modules/playback/redge-keys';

const generationId = 'e3b56de21bb53d52f90ae5a91b7285c2c0523425d655b20f473b7a4793b72bed';
const videoId = 'cmv1jekin002deh01ixfuam3u';
const root = Buffer.alloc(32, 9).toString('base64url');
const GiB = 1024 ** 3;

describe('RedgeVideoProcessor scheduling of work and scratch', () => {
  let workDir: string;
  let env: Record<string, string>;
  let reservations: number[];
  let free: number;
  let mark: string;

  const video = () => ({
    id: videoId, height: 810, durationSeconds: 2849, encryptionKeyId: `derived:v2:r1:${videoId}`, hlsPrefix: `hls/${videoId}/`,
    mobileStatus: 'READY', mobileProcessedAt: new Date(mark), mobileGeneration: 1, sourceKey: 'uploads/source.mp4',
    renditions: [
      { height: 480, width: 854, playlistKey: `hls/${videoId}/480p/index.m3u8`, sizeBytes: 30_000_000n },
      { height: 720, width: 1280, playlistKey: `hls/${videoId}/720p/index.m3u8`, sizeBytes: 60_000_000n },
    ],
  });

  function setup() {
    const asset = {
      id: generationId, videoId, rootId: 'r1', status: 'QUEUED', retryNumber: 1, sourceKey: 'uploads/source.mp4',
      video: { sourceKey: 'uploads/source.mp4', sourceSizeBytes: 68_346_293n, durationSeconds: 2849, deletedAt: null, status: 'READY' },
    };
    const prisma = {
      redgeDashAsset: {
        findUnique: jest.fn().mockResolvedValue(asset),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      video: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findFirst: jest.fn(async () => video()) },
    };
    const storage = {
      objectSizeStrict: jest.fn().mockResolvedValue(68_346_293),
      downloadToFile: jest.fn(async (_b: string, _k: string, dest: string) => writeFile(dest, 'source')),
    };
    const scratch = {
      assess: jest.fn(async (_dir: string, bytes: number) => ({ ok: bytes + 30 * GiB <= free })),
      reserve: jest.fn(async (_id: string, bytes: number) => { reservations.push(bytes); return async () => undefined; }),
      watch: jest.fn(() => () => undefined),
    };
    const config = {
      get: (name: string) => env[name],
      getOrThrow: () => ({ workDir, ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', keyRoots: { r1: 'hls-root' } }),
    };
    const processor = new RedgeVideoProcessor(prisma as never, storage as never, config as never, scratch as never);
    const job = { id: `${generationId}-retry-1`, data: { generationId, retryNumber: 1 }, attemptsMade: 0, opts: { attempts: 4 } };
    return { processor, job: job as never, prisma, storage, scratch };
  }

  const tracksIn = async (dir: string) => {
    await writeFile(join(dir, 'input-audio.mp4'), 'a'.repeat(10));
    await writeFile(join(dir, 'input-480.mp4'), 'b'.repeat(20));
    await writeFile(join(dir, 'input-720.mp4'), 'c'.repeat(30));
    return { audioPath: join(dir, 'input-audio.mp4'), renditions: [
      { height: 480 as const, path: join(dir, 'input-480.mp4') }, { height: 720 as const, path: join(dir, 'input-720.mp4') }] };
  };

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'redge-proc-'));
    env = { REDGE_MANUAL_PROCESS: 'true', REDGE_PACKAGER_PATH: '/usr/local/bin/packager', REDGE_KEY_ROOT_R1: root };
    reservations = [];
    free = 36 * GiB;
    mark = '2026-12-01T00:00:00.000Z';
    jest.mocked(prepareRedgeTracks).mockReset().mockImplementation(async ({ directory }) => tracksIn(directory));
    jest.mocked(prepareRedgeTracksFromHls).mockReset().mockImplementation(async ({ directory }) => tracksIn(directory));
    jest.mocked(packageRedgeDash).mockReset().mockImplementation(async ({ scratchRoot }) => {
      const directory = join(scratchRoot, 'redge-dash-x');
      await mkdir(directory);
      return { directory, manifestPath: join(directory, 'manifest.mpd'), objects: [] };
    });
    jest.mocked(publishRedgeGeneration).mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => rm(workDir, { recursive: true, force: true }));

  async function writeCheckpoint(generation = generationId) {
    const dir = join(workDir, 'redge', generationId + '-ready');
    await mkdir(dir, { recursive: true });
    const key = (t: RedgeTrack) => deriveRedgeTrackKey(root, videoId, generation, t).id.toString('hex')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    const names = { audio: 'audio.mp4', '480': 'video-480.mp4', '720': 'video-720.mp4' } as const;
    const sets = (Object.keys(names) as RedgeTrack[]).map((t) =>
      `<AdaptationSet cenc:default_KID="${key(t)}"><BaseURL>${names[t]}</BaseURL></AdaptationSet>`).join('');
    await writeFile(join(dir, 'manifest.mpd'), `<MPD type="static">${sets}</MPD>`);
    for (const n of Object.values(names)) await writeFile(join(dir, n), 'ftyp tenc moof mdat');
    await writeFile(join(dir, 'tracks.json'), '[480,720]');
    return dir;
  }

  it('waits for the mobile version of a new upload, then gives up the wait after six hours', async () => {
    env.REDGE_REMUX_MODE = 'on';
    const { processor, job, prisma } = setup();
    prisma.video.findFirst.mockImplementation(async () => ({ ...video(), mobileStatus: 'PROCESSING' }));
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    const fresh = Object.assign(job as object, { timestamp: Date.now(), moveToDelayed }) as never;
    await expect(processor.process(fresh, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
    expect(prisma.redgeDashAsset.updateMany).not.toHaveBeenCalled();

    Object.assign(job as object, { timestamp: Date.now() - 7 * 3600_000 });
    await processor.process(job, 'token');
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('preserves a resumable checkpoint while an automatic remux job waits for Mobile HLS', async () => {
    env.REDGE_REMUX_MODE = 'on';
    const directory = await writeCheckpoint();
    const { processor, prisma, job, scratch, storage } = setup();
    prisma.video.findFirst.mockImplementation(async () => ({ ...video(), mobileStatus: 'PROCESSING' }));
    const moveToDelayed = jest.fn().mockResolvedValue(undefined);
    Object.assign(job as object, { timestamp: Date.now(), moveToDelayed });

    await processor.cleanPublishedCheckpoints();
    await expect(processor.process(job, 'token')).rejects.toBeInstanceOf(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(prisma.redgeDashAsset.updateMany).not.toHaveBeenCalled();
    expect(scratch.reserve).not.toHaveBeenCalled();
    expect(storage.objectSizeStrict).not.toHaveBeenCalled();
    await expect(stat(join(directory, 'manifest.mpd'))).resolves.toBeDefined();
  });

  it.each(['READY', 'FAILED', 'PROCESSING'] as const)(
    'only removes a verified published checkpoint at startup (%s)',
    async (status) => {
      const dir = await writeCheckpoint();
      const { processor, prisma, storage } = setup();
      const prefix = 'dash/' + videoId + '/' + generationId;
      prisma.redgeDashAsset.findUnique.mockResolvedValue({
        id: generationId, videoId, objectPrefix: prefix, status,
        publishedAt: new Date(), heights: [480, 720],
      } as never);
      const manifest = Buffer.from('<MPD type="static"><BaseURL>audio.mp4</BaseURL>' +
        '<BaseURL>video-480.mp4</BaseURL><BaseURL>video-720.mp4</BaseURL></MPD>');
      Object.assign(storage, {
        getObjectBuffer: jest.fn(async () => manifest),
        getObjectRange: jest.fn(async () => ({ body: Buffer.from('ftyp tenc moof mdat') })),
      });
      await writeFile(join(dir, 'manifest.mpd'), manifest);
      storage.objectSizeStrict.mockImplementation(async (_bucket?: string, key?: string) =>
        key?.endsWith('manifest.mpd') ? manifest.length : Buffer.byteLength('ftyp tenc moof mdat'));

      await processor.cleanPublishedCheckpoints();

      if (status === 'READY') await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      else {
        await expect(stat(dir)).resolves.toBeDefined();
        expect(storage.objectSizeStrict).not.toHaveBeenCalled();
      }
    },
  );

  it('preserves a READY checkpoint if a required remote track is missing', async () => {
    const dir = await writeCheckpoint();
    const { processor, prisma, storage } = setup();
    prisma.redgeDashAsset.findUnique.mockResolvedValue({
      id: generationId, videoId, status: 'READY', publishedAt: new Date(), heights: [480, 720],
      objectPrefix: 'dash/' + videoId + '/' + generationId,
    } as never);
    storage.objectSizeStrict.mockImplementation(async (_bucket?: string, key?: string) =>
      key?.endsWith('video-720.mp4') ? 0 : 100);

    await processor.cleanPublishedCheckpoints();

    await expect(stat(dir)).resolves.toBeDefined();
  });

  it('preserves same-sized local media when it differs from the published bytes', async () => {
    const dir = await writeCheckpoint();
    const { processor, prisma, storage } = setup();
    prisma.redgeDashAsset.findUnique.mockResolvedValue({
      id: generationId, videoId, status: 'READY', publishedAt: new Date(), heights: [480, 720],
      objectPrefix: 'dash/' + videoId + '/' + generationId,
    } as never);
    const manifest = Buffer.from('<MPD type="static"><BaseURL>audio.mp4</BaseURL>' +
      '<BaseURL>video-480.mp4</BaseURL><BaseURL>video-720.mp4</BaseURL></MPD>');
    await writeFile(join(dir, 'manifest.mpd'), manifest);
    Object.assign(storage, {
      getObjectBuffer: jest.fn(async () => manifest),
      getObjectRange: jest.fn(async () => ({ body: Buffer.alloc('ftyp tenc moof mdat'.length) })),
    });
    storage.objectSizeStrict.mockImplementation(async (_bucket?: string, key?: string) =>
      key?.endsWith('manifest.mpd') ? manifest.length : 'ftyp tenc moof mdat'.length);

    await processor.cleanPublishedCheckpoints();

    await expect(stat(dir)).resolves.toBeDefined();
  });

  it('publishes an existing checkpoint with a readback-sized reservation, on a disk the old 7.13 GiB check refused', async () => {
    free = 30 * GiB + 1 * GiB;
    const dir = await writeCheckpoint();
    const { processor, job, storage } = setup();
    await processor.process(job);
    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(prepareRedgeTracks).not.toHaveBeenCalled();
    expect(prepareRedgeTracksFromHls).not.toHaveBeenCalled();
    expect(packageRedgeDash).not.toHaveBeenCalled();
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toBeLessThan(300 * 1024 ** 2);
    expect(publishRedgeGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ videoId, generationId, directory: dir, heights: [480, 720] }), expect.anything(), expect.anything());
  });

  it('refuses to publish a checkpoint whose key IDs belong to another generation', async () => {
    await writeCheckpoint('f'.repeat(64));
    const { processor, job } = setup();
    await expect(processor.process(job)).rejects.toThrow('checkpoint verification (Redge checkpoint does not match the generation)');
    expect(publishRedgeGeneration).not.toHaveBeenCalled();
  });

  it('keeps the encode path when remux is not enabled (default)', async () => {
    const { processor, job, prisma } = setup();
    await processor.process(job);
    expect(prisma.video.findFirst).not.toHaveBeenCalled();
    expect(prepareRedgeTracksFromHls).not.toHaveBeenCalled();
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
    expect(publishRedgeGeneration).toHaveBeenCalledTimes(1);
    // stage 1 (encode bound) then stage 2 (real prepared bytes)
    expect(reservations).toHaveLength(2);
    expect(reservations[0]).toBeLessThan(2 * GiB);
    expect(reservations[1]).toBeLessThan(reservations[0]);
  });

  it('remuxes an allowlisted, eligible video without downloading or encoding the source', async () => {
    env.REDGE_REMUX_MODE = 'allowlist';
    env.REDGE_REMUX_VIDEO_IDS = videoId;
    const { processor, job, storage } = setup();
    await processor.process(job);
    expect(prepareRedgeTracksFromHls).toHaveBeenCalledTimes(1);
    expect(prepareRedgeTracks).not.toHaveBeenCalled();
    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(reservations[0]).toBe(Math.ceil(90_000_000 * 2.1) + 256 * 1024 ** 2);
    expect(jest.mocked(packageRedgeDash).mock.calls[0][0].tracks.map((t) => [t.track, t.key.track]))
      .toEqual([['audio', 'AUDIO'], ['480', 'VIDEO_SD'], ['720', 'VIDEO_HD']]);
    expect(publishRedgeGeneration).toHaveBeenCalledTimes(1);
  });

  it('falls back to the encode path for the same generation when the HLS is not remuxable', async () => {
    env.REDGE_REMUX_MODE = 'on';
    jest.mocked(prepareRedgeTracksFromHls).mockRejectedValueOnce(new RedgeRemuxIneligible('unexpected audio stream'));
    const { processor, job, storage } = setup();
    await processor.process(job);
    expect(storage.downloadToFile).toHaveBeenCalledTimes(1);
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
    expect(publishRedgeGeneration).toHaveBeenCalledTimes(1);
  });

  it('falls back when the mobile pipeline rewrote the HLS while it was being read', async () => {
    env.REDGE_REMUX_MODE = 'on';
    jest.mocked(prepareRedgeTracksFromHls).mockImplementationOnce(async ({ directory }) => {
      mark = '2026-12-10T00:00:00.000Z';
      return tracksIn(directory);
    });
    const { processor, job } = setup();
    await processor.process(job);
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
  });

  it('skips remux for a video without a usable 720 rung and encodes instead', async () => {
    env.REDGE_REMUX_MODE = 'on';
    const { processor, job, prisma } = setup();
    prisma.video.findFirst.mockResolvedValueOnce({ ...video(), renditions: [video().renditions[0]] } as never);
    await processor.process(job);
    expect(prepareRedgeTracksFromHls).not.toHaveBeenCalled();
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
  });

  it('does not remux HLS that belongs to a different source revision', async () => {
    env.REDGE_REMUX_MODE = 'on';
    const { processor, job, prisma } = setup();
    prisma.video.findFirst.mockResolvedValueOnce({ ...video(), sourceKey: 'uploads/replaced.mp4' } as never);
    await processor.process(job);
    expect(prepareRedgeTracksFromHls).not.toHaveBeenCalled();
    expect(prepareRedgeTracks).toHaveBeenCalledTimes(1);
  });

  it('defers (retryable, not failed) when the disk cannot hold the next stage, before downloading anything', async () => {
    free = 30 * GiB + 100 * 1024 ** 2;
    const { processor, job, storage, prisma } = setup();
    await expect(processor.process(job)).rejects.toThrow('preflight (Redge scratch capacity is insufficient)');
    expect(storage.downloadToFile).not.toHaveBeenCalled();
    expect(prisma.redgeDashAsset.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'FAILED' } }));
  });

  it('does not treat a network failure during remux as ineligibility', async () => {
    env.REDGE_REMUX_MODE = 'on';
    jest.mocked(prepareRedgeTracksFromHls).mockRejectedValueOnce(new Error('socket hang up'));
    const { processor, job } = setup();
    await expect(processor.process(job)).rejects.toThrow('HLS remux');
    expect(prepareRedgeTracks).not.toHaveBeenCalled();
  });
});
