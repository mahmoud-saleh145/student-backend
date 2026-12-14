import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';

import { validateEnv as validate } from '../../src/config/env.validation';
import { activeRedgeRootId, redgeJobId, RedgeUploadQueue } from '../../src/modules/videos/redge-upload-queue.service';
import { deriveRedgeTrackKey } from '../../src/modules/playback/redge-keys';

// Test-only roots, never production values.
const ROOT_R1 = randomBytes(32).toString('base64url');
const ROOT_R2 = randomBytes(32).toString('base64url');
const MINIMAL = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/edu',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  JWT_PLAYBACK_SECRET: 'c'.repeat(48),
  MEDIA_SIGNING_KEY: 'd'.repeat(48),
  HLS_KEY_ROOT: 'e'.repeat(48),
};

function queueWith(config: Record<string, string | undefined>) {
  const upsert = jest.fn(async ({ create }: { create: Record<string, unknown> }) => ({ ...create, status: 'QUEUED', retryNumber: 0 }));
  const add = jest.fn().mockResolvedValue({});
  const service = Object.assign(Object.create(RedgeUploadQueue.prototype), {
    prisma: { redgeDashAsset: { upsert } },
    config: { get: (k: string) => ({ REDGE_MANUAL_PROCESS: 'true', ...config })[k] },
    queue: { add },
    logger: { log: jest.fn(), warn: jest.fn() },
  });
  return { service, upsert };
}

describe('Redge key root rotation', () => {
  it('defaults new generations to r1, so behaviour is unchanged until the switch', async () => {
    const { service, upsert } = queueWith({});
    await service.record({ id: 'video', sourceKey: 'src' }, true, 'manual');
    expect(upsert.mock.calls[0][0].create.rootId).toBe('r1');
    const expectedId = createHash('sha256').update(JSON.stringify(['video', 'src', 'r1'])).digest('hex');
    expect(upsert.mock.calls[0][0].create.id).toBe(expectedId);
  });

  it('creates new generations under the active root, with a distinct generation id', async () => {
    const { service, upsert } = queueWith({ REDGE_ACTIVE_KEY_ROOT_ID: 'R2' });
    await service.record({ id: 'video', sourceKey: 'src' }, true, 'manual');
    const created = upsert.mock.calls[0][0].create;
    expect(created.rootId).toBe('r2');
    const r1Id = createHash('sha256').update(JSON.stringify(['video', 'src', 'r1'])).digest('hex');
    expect(created.id).not.toBe(r1Id);
    expect(created.objectPrefix).toBe(`dash/video/${created.id}`);
  });

  it('rejects malformed root ids', () => {
    expect(activeRedgeRootId(undefined)).toBe('r1');
    expect(() => activeRedgeRootId('r 2')).toThrow();
    expect(() => activeRedgeRootId('../r2')).toThrow();
  });

  it('derives different content keys per root, so r2 media never depends on r1', () => {
    const a = deriveRedgeTrackKey(ROOT_R1, 'video', 'gen', '480');
    const b = deriveRedgeTrackKey(ROOT_R2, 'video', 'gen', '480');
    expect(Buffer.compare(a.value, b.value)).not.toBe(0);
    expect(Buffer.compare(a.id, b.id)).not.toBe(0);
  });

  describe('boot validation', () => {
    function run(extra: Record<string, string>) {
      return () => validate({ ...MINIMAL, ...extra });
    }

    it('refuses an active root whose secret is missing or short', () => {
      expect(run({ REDGE_ACTIVE_KEY_ROOT_ID: 'r2' })).toThrow(/REDGE_KEY_ROOT_R2/);
      expect(run({ REDGE_ACTIVE_KEY_ROOT_ID: 'r2', REDGE_KEY_ROOT_R2: 'short' })).toThrow(/REDGE_KEY_ROOT_R2/);
      expect(run({ REDGE_ACTIVE_KEY_ROOT_ID: 'r2', REDGE_KEY_ROOT_R2: 'x'.repeat(48) })).toThrow(/REDGE_KEY_ROOT_R2/);
      expect(run({ REDGE_ACTIVE_KEY_ROOT_ID: 'r 2' })).toThrow();
    });

    it('leaves the default (r1) unchanged when nothing is set', () => {
      expect(run({})).not.toThrow();
    });

    it('accepts r2 when its secret is present, keeping r1 available for existing media', () => {
      expect(run({ REDGE_ACTIVE_KEY_ROOT_ID: 'r2', REDGE_KEY_ROOT_R1: ROOT_R1, REDGE_KEY_ROOT_R2: ROOT_R2 })).not.toThrow();
    });
  });
});

describe('Redge worker with an unavailable key root', () => {
  const generationId = 'a'.repeat(64);
  function processorFor(env: Record<string, string | undefined>) {
    const asset = {
      id: generationId, videoId: 'video', rootId: 'r2', status: 'QUEUED', retryNumber: 0, sourceKey: 'src',
      video: { sourceKey: 'src', sourceSizeBytes: 1n, durationSeconds: 60, deletedAt: null, status: 'PROCESSING' },
    };
    const prisma = {
      redgeDashAsset: { findUnique: jest.fn().mockResolvedValue(asset), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      video: { updateMany: jest.fn(), findFirst: jest.fn() },
    };
    const config = {
      get: (k: string) => ({ REDGE_MANUAL_PROCESS: 'true', ...env })[k],
      getOrThrow: () => ({ workDir: '/nonexistent', ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', keyRoots: {} }),
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { RedgeVideoProcessor } = require('../../src/jobs/processors/redge-video.processor');
    const processor = new RedgeVideoProcessor(prisma, {}, config, {});
    const job = { id: redgeJobId(generationId, 0), data: { generationId, retryNumber: 0 }, attemptsMade: 0, opts: { attempts: 4 } };
    return { processor, prisma, job };
  }

  it('refuses the job without claiming, failing or touching the generation', async () => {
    const { processor, prisma, job } = processorFor({ REDGE_KEY_ROOT_R1: ROOT_R1 });
    await expect(processor.process(job)).rejects.toThrow('Redge key root "r2" is not configured on this worker');
    expect(prisma.redgeDashAsset.updateMany).not.toHaveBeenCalled();
    expect(prisma.video.updateMany).not.toHaveBeenCalled();
  });

  it('never falls back to another root, even when r1 is configured', async () => {
    const { processor, job } = processorFor({ REDGE_KEY_ROOT_R1: ROOT_R1, REDGE_KEY_ROOT_R2: '' });
    await expect(processor.process(job)).rejects.toThrow(/not configured/);
  });
});
