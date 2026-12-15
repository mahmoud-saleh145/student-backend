import { settleFailedRedgeUpload, RedgeUploadQueue } from '../../src/modules/videos/redge-upload-queue.service';
import { GumletDrmService } from '../../src/modules/playback/gumlet-drm.service';
import { GumletIngestService } from '../../src/modules/videos/gumlet-ingest.service';
import { VideosService } from '../../src/modules/videos/videos.service';

/** Policy: with GUMLET_PROCESSING_ENABLED unset, nothing new reaches Gumlet. */
const ACTOR = { id: 'admin', role: 'ADMIN' } as never;

function service(video: Record<string, unknown> | null, moved = 1) {
  const updateMany = jest.fn().mockResolvedValue({ count: moved });
  const record = jest.fn().mockResolvedValue('QUEUED');
  const add = jest.fn().mockResolvedValue({ id: 'job' });
  const replaceFailedAsset = jest.fn();
  const adopt = jest.fn();
  const settleMobile = jest.fn().mockResolvedValue({ queued: true });
  const svc = Object.assign(Object.create(VideosService.prototype), {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    prisma: { video: { findFirst: jest.fn().mockResolvedValue(video), updateMany, findMany: jest.fn().mockResolvedValue(video ? [video] : []) } },
    access: { assertCanManageCourse: jest.fn() },
    storage: { objectSizeStrict: jest.fn().mockResolvedValue(100) },
    redgeUploads: { acceptsUploads: () => true, canCreateExclusiveUpload: () => false, record },
    queue: { add, getJob: jest.fn().mockResolvedValue(null) },
    gumletIngest: { replaceFailedAsset, adopt },
    announcer: { settle: jest.fn() },
    cfg: { drm: { enabled: true, provider: 'gumlet', gumlet: {} } },
    settleMobileIntentOnComplete: settleMobile,
  });
  return { svc, updateMany, record, add, replaceFailedAsset, adopt, settleMobile };
}

describe('Gumlet processing switched off (the default)', () => {
  const fetchSpy = jest.spyOn(globalThis, 'fetch');
  beforeEach(() => {
    delete process.env.GUMLET_PROCESSING_ENABLED;
    fetchSpy.mockReset();
  });
  afterEach(() => expect(fetchSpy).not.toHaveBeenCalled());
  afterAll(() => fetchSpy.mockRestore());

  it('refuses asset creation at the only call that sends Gumlet work', async () => {
    const gumlet = Object.assign(Object.create(GumletDrmService.prototype), { cfg: { apiKey: 'k', workspaceId: 'w' } });
    await expect(gumlet.createAsset({ sourceUrl: 'https://source.test/a' })).rejects.toThrow(/switched off/);
  });

  it('refuses adopt and failed-asset replacement before anything is written', async () => {
    const update = jest.fn();
    const ingest = Object.assign(Object.create(GumletIngestService.prototype), {
      prisma: { video: { update, updateMany: update, findFirst: jest.fn().mockResolvedValue({ id: 'v', sourceKey: 's', gumletAssetId: null }) } },
    });
    await expect(ingest.adopt('v')).rejects.toThrow(/switched off/);
    await expect(ingest.replaceFailedAsset('v')).rejects.toThrow(/switched off/);
    expect(update).not.toHaveBeenCalled();
  });

  it('routes new web uploads to Redge, and fails closed if Redge is off', () => {
    const { svc } = service(null);
    expect(svc.resolveNewVideoProvider()).toBe('redge');
    svc.redgeUploads.acceptsUploads = () => false;
    expect(() => svc.resolveNewVideoProvider()).toThrow(/Redge processing is not enabled/);
  });

  it('refuses to retry a failed Gumlet video', async () => {
    const t = service({ id: 'v', courseId: 'c', sourceKey: 's', status: 'FAILED', drmProvider: 'gumlet', gumletAssetId: 'a', gumletStatus: 'errored' });
    await expect(t.svc.retryProcessing('v', ACTOR)).rejects.toThrow(/switched off/);
    expect(t.replaceFailedAsset).not.toHaveBeenCalled();
    expect(t.add).not.toHaveBeenCalled();
  });

  it('settles only the mobile side when a failed Gumlet upload is confirmed again', async () => {
    const t = service({ id: 'v', courseId: 'c', sourceKey: 's', status: 'FAILED', drmProvider: 'gumlet' });
    t.svc.workerStatus = jest.fn().mockResolvedValue({});
    t.svc.prisma.video.update = jest.fn().mockResolvedValue({});
    const result = await t.svc.completeUpload('v', ACTOR);
    expect(result.gumlet).toEqual({ queued: false });
    expect(t.settleMobile).toHaveBeenCalledWith(expect.anything(), { accepting: true }, 'admin');
    expect(t.add).not.toHaveBeenCalled();
  });

  describe('a job already in the original web queue', () => {
    it('hands an upload Gumlet never received to Redge', async () => {
      const t = service({ drmProvider: 'gumlet', gumletAssetId: null, gumletStatus: null, status: 'QUEUED' });
      await expect(t.svc.divertFromLegacyWebJob('v', 's')).resolves.toBe(true);
      expect(t.record).toHaveBeenCalledWith({ id: 'v', sourceKey: 's' }, true);
    });

    it('drops a retry of a failed Gumlet asset without writing or resubmitting', async () => {
      const t = service({ drmProvider: 'gumlet', gumletAssetId: 'a', gumletStatus: 'errored', status: 'FAILED' }, 0);
      await expect(t.svc.divertFromLegacyWebJob('v', 's')).resolves.toBe(true);
      expect(t.record).not.toHaveBeenCalled();
    });

    it('never lets a Redge video fall through to the legacy encoder', async () => {
      await expect(service({ drmProvider: 'redge', status: 'QUEUED' }).svc.divertFromLegacyWebJob('v', 's')).resolves.toBe(true);
    });

    it.each([
      ['an asset Gumlet is still processing', { drmProvider: 'gumlet', gumletAssetId: 'a', gumletStatus: 'processing', status: 'PROCESSING' }],
      ['a legacy video', { drmProvider: null, gumletAssetId: null, gumletStatus: null, status: 'QUEUED' }],
    ])('leaves %s alone', async (_name, video) => {
      await expect(service(video).svc.divertFromLegacyWebJob('v', 's')).resolves.toBe(false);
    });
  });

  it('accepts uploads with manual Redge processing alone, and only while Gumlet is off', () => {
    const queue = new RedgeUploadQueue(null as never, { get: (key: string) => String(key === 'REDGE_MANUAL_PROCESS') } as never, null as never);
    expect(queue.acceptsUploads()).toBe(true);
    process.env.GUMLET_PROCESSING_ENABLED = 'true';
    expect(queue.acceptsUploads()).toBe(false);
  });
});

describe('a terminally failed Redge-only upload', () => {
  it('settles the web side so the mobile announcement is released', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = { redgeDashAsset: { findUnique: jest.fn().mockResolvedValue({ videoId: 'v', sourceKey: 's', status: 'FAILED' }) }, video: { updateMany } };
    await settleFailedRedgeUpload(prisma as never, 'g');
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'v', sourceKey: 's', drmProvider: 'redge' }),
      data: expect.objectContaining({ status: 'FAILED' }),
    }));
  });

  it('does nothing while the generation is not failed', async () => {
    const updateMany = jest.fn();
    await settleFailedRedgeUpload({ redgeDashAsset: { findUnique: jest.fn().mockResolvedValue({ videoId: 'v', sourceKey: 's', status: 'QUEUED' }) }, video: { updateMany } } as never, 'g');
    expect(updateMany).not.toHaveBeenCalled();
  });
});
