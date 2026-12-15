import { RedgeUploadQueue } from '../../src/modules/videos/redge-upload-queue.service';
import { VideosService } from '../../src/modules/videos/videos.service';
import { VideosController } from '../../src/modules/videos/videos.controller';
import { ROLES_KEY } from '../../src/common/decorators/roles.decorator';

// Covers the Gumlet rollback mode; the default is in gumlet-processing-disabled.spec.ts.
process.env.GUMLET_PROCESSING_ENABLED = 'true';

describe('manual Redge scheduling', () => {
  function setup() {
    const findMany = jest.fn().mockResolvedValue([{ id: 'ready', sourceKey: 'source-a' }, { id: 'pending', sourceKey: 'source-b' }]);
    const status = jest.fn().mockResolvedValueOnce({ status: 'READY' }).mockResolvedValue(null);
    const record = jest.fn().mockResolvedValue('QUEUED');
    const objectSizeStrict = jest.fn().mockResolvedValue(100);
    const service = Object.assign(Object.create(VideosService.prototype), {
      prisma: { video: { findMany } }, storage: { objectSizeStrict },
      redgeUploads: { isManualEnabled: () => true, status, record },
    });
    return { service, findMany, status, record, objectSizeStrict };
  }

  it('limits the route to administrators', () => {
    expect(Reflect.getMetadata(ROLES_KEY, VideosController.prototype.scheduleSelectedRedgeVideos))
      .toEqual(expect.arrayContaining(['ADMIN', 'MASTER']));
    expect(Reflect.getMetadata(ROLES_KEY, VideosController.prototype.scheduleSelectedRedgeVideos))
      .not.toContain('TEACHER');
  });

  it('deduplicates a selection and never reprocesses a READY video', async () => {
    const { service, record, objectSizeStrict } = setup();
    await expect(service.scheduleSelectedRedgeVideos('course', ['ready', 'ready', 'pending'])).resolves.toEqual({
      results: [{ videoId: 'ready', status: 'READY' }, { videoId: 'pending', status: 'QUEUED' }],
    });
    expect(objectSizeStrict).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({ id: 'pending', sourceKey: 'source-b' }, true, 'manual');
  });

  it('rejects the whole selection before enqueueing if a video is out of scope', async () => {
    const { service, findMany, record } = setup();
    findMany.mockResolvedValueOnce([]);
    await expect(service.scheduleSelectedRedgeVideos('course', ['other'])).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
  });
});

describe('manual Redge retry intents', () => {
  const failed = { id: 'generation', sourceKey: 'original', retryNumber: 0 };

  it('schedules only one retry even when two administrators retry the same failure', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const findUnique = jest.fn().mockResolvedValue({ status: 'QUEUED' });
    const add = jest.fn().mockResolvedValue({});
    const service = Object.assign(Object.create(RedgeUploadQueue.prototype), {
      prisma: { redgeDashAsset: { updateMany, findUnique } }, queue: { add },
    });
    await expect(Promise.all([service.retryFailed(failed), service.retryFailed(failed)])).resolves.toEqual(['QUEUED', 'QUEUED']);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'FAILED', retryNumber: 0, sourceKey: 'original' }),
      data: { status: 'QUEUED', retryNumber: 1 },
    }));
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith('redge-dash', { generationId: 'generation', retryNumber: 1 },
      expect.objectContaining({ jobId: 'generation-retry-1' }));
  });

  it('reconciles the current retry job rather than the original failed job', async () => {
    const getJob = jest.fn().mockResolvedValue(null);
    const add = jest.fn().mockResolvedValue({});
    const findMany = jest.fn().mockResolvedValue([{ id: 'generation', retryNumber: 1 }]);
    const service = Object.assign(Object.create(RedgeUploadQueue.prototype), {
      config: { get: () => 'true' }, prisma: { redgeDashAsset: { findMany } }, queue: { getJob, add },
    });
    await service.reconcile();
    expect(getJob).toHaveBeenCalledWith('generation-retry-1');
    expect(add).toHaveBeenCalledWith('redge-dash', { generationId: 'generation', retryNumber: 1 },
      expect.objectContaining({ jobId: 'generation-retry-1' }));
  });
});

describe('exclusive Redge uploads', () => {
  it('requires explicit opt-in, auto processing, Widevine, and verified-ready routing', () => {
    const fields = {
      REDGE_EXCLUSIVE_NEW_UPLOADS: 'true', REDGE_AUTO_PROCESS: 'true',
      REDGE_WIDEVINE_ENABLED: 'true', REDGE_ROLLOUT_READY: 'true',
    };
    const service = new RedgeUploadQueue(null as never, { get: (key: keyof typeof fields) => fields[key] } as never, null as never);
    expect(service.canCreateExclusiveUpload()).toBe(true);
    for (const field of Object.keys(fields) as Array<keyof typeof fields>) {
      fields[field] = 'false';
      expect(service.canCreateExclusiveUpload()).toBe(false);
      fields[field] = 'true';
    }
  });
});

describe('independent Redge processing flags', () => {
  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])('keeps manual=%s independent of auto=%s', async (manual, auto) => {
    const add = jest.fn().mockResolvedValue({});
    const upsert = jest.fn().mockResolvedValue({ status: 'QUEUED', retryNumber: 0 });
    const service = new RedgeUploadQueue(
      { redgeDashAsset: { upsert } } as never,
      { get: (key: string) => key === 'REDGE_MANUAL_PROCESS' ? String(manual) : String(auto) } as never,
      { add } as never,
    );
    await service.record({ id: 'ordinary', sourceKey: 'ordinary-source' }, true);
    await service.record({ id: 'pilot', sourceKey: 'pilot-source' }, true, 'manual');
    expect(upsert.mock.calls.map(([input]) => input.create.videoId)).toEqual([
      ...(auto ? ['ordinary'] : []), ...(manual ? ['pilot'] : []),
    ]);
    expect(add).toHaveBeenCalledTimes(Number(manual) + Number(auto));
  });
});

describe('manual-only worker registration', () => {
  it('enables only the requested Redge processor when manual processing is on', async () => {
    const { selectProcessors } = await import('../../src/jobs/jobs.module');
    const { RedgeVideoProcessor } = await import('../../src/jobs/processors/redge-video.processor');
    const env = jest.replaceProperty(process, 'env', {
      ...process.env, REDGE_AUTO_PROCESS: 'false', REDGE_MANUAL_PROCESS: 'true',
    });
    try {
      expect(selectProcessors('redge-video-processing', false)).toEqual([RedgeVideoProcessor]);
      expect(selectProcessors(undefined, false)).toContain(RedgeVideoProcessor);
      process.env.REDGE_MANUAL_PROCESS = 'false';
      expect(selectProcessors('redge-video-processing', false)).toEqual([]);
      expect(selectProcessors(undefined, false)).not.toContain(RedgeVideoProcessor);
    } finally {
      env.restore();
    }
  });
});
