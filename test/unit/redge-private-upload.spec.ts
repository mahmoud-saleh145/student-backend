import { RedgeUploadQueue } from '../../src/modules/videos/redge-upload-queue.service';

// Covers the Gumlet rollback mode; the default is in gumlet-processing-disabled.spec.ts.
process.env.GUMLET_PROCESSING_ENABLED = 'true';

describe('private automatic Redge upload', () => {
  const course = 'c' + 'a'.repeat(24);
  const video = 'c' + 'b'.repeat(24);
  const selected = { id: video, sourceKey: 'source-a' };
  const other = { id: 'c' + 'd'.repeat(24), sourceKey: 'source-b' };
  const combinations = [false, true].flatMap(manual =>
    [false, true].flatMap(scoped => [false, true].map(global => [manual, scoped, global] as const)),
  );

  function setup(manual: boolean, scope: string | undefined, global: boolean) {
    const findFirst = jest.fn().mockResolvedValue({ id: video });
    const upsert = jest.fn().mockResolvedValue({ status: 'QUEUED', retryNumber: 0 });
    const add = jest.fn().mockResolvedValue({});
    const config: Record<string, string | undefined> = {
      REDGE_MANUAL_PROCESS: String(manual),
      REDGE_AUTO_PROCESS: String(global),
      REDGE_PRIVATE_AUTO_UPLOAD: scope,
    };
    const service = new RedgeUploadQueue(
      { redgeDashAsset: { upsert }, video: { findFirst } } as never,
      { get: (name: string) => config[name] } as never,
      { add } as never,
    );
    return { service, findFirst, upsert, add };
  }

  it.each(combinations)('keeps manual=%s scoped=%s and global=%s independent', async (manual, scoped, global) => {
    const { service, upsert } = setup(manual, scoped ? course + ':' + video : undefined, global);
    await expect(service.record(selected, true)).resolves.toBe(global || scoped ? 'QUEUED' : undefined);
    await expect(service.record(other, true)).resolves.toBe(global ? 'QUEUED' : undefined);
    await expect(service.record(other, true, 'manual')).resolves.toBe(manual ? 'QUEUED' : undefined);
    expect(upsert).toHaveBeenCalledTimes(Number(global || scoped) + Number(global) + Number(manual));
    expect(service.canCreateExclusiveUpload()).toBe(false);
  });

  it('checks the current source, owning HIDDEN course and private attachments', async () => {
    const { service, findFirst, upsert, add } = setup(false, course + ':' + video, false);
    findFirst.mockResolvedValueOnce(null);
    await expect(service.record(selected, true)).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: video, sourceKey: 'source-a', courseId: course, deletedAt: null,
        course: expect.objectContaining({ status: 'HIDDEN' }),
        lessonLinks: expect.objectContaining({ none: expect.any(Object) }),
      }),
    }));
    expect(upsert).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('fails closed on malformed scope and never processes a second video', async () => {
    const { service, findFirst, add } = setup(false, course + ':' + video + ',*', false);
    await expect(service.record(selected, true)).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('uses one generation and one BullMQ job identity across repeated completion', async () => {
    const { service, add } = setup(false, course + ':' + video, false);
    await Promise.all([service.record(selected, true), service.record(selected, true)]);
    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls[0]).toEqual(add.mock.calls[1]);
    expect(add.mock.calls[0][2].jobId).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('scoped Redge worker and reconciliation', () => {
  const course = 'c' + 'a'.repeat(24);
  const video = 'c' + 'b'.repeat(24);
  const generationId = 'a'.repeat(64);
  const config = { get: (key: string) => key === 'REDGE_PRIVATE_AUTO_UPLOAD' ? course + ':' + video : undefined };

  it('does not reconcile unrelated queued videos when only the private scope is active', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const queue = new RedgeUploadQueue({ redgeDashAsset: { findMany } } as never, config as never, null as never);
    await queue.reconcile();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ video: expect.objectContaining({ id: video, courseId: course }) }),
    }));
  });

  it('lets a scope-only worker consume Redge jobs and rejects out-of-scope assets before touching storage', async () => {
    const { RedgeVideoProcessor } = await import('../../src/jobs/processors/redge-video.processor');
    const { selectProcessors } = await import('../../src/jobs/jobs.module');
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env, REDGE_AUTO_PROCESS: 'false', REDGE_MANUAL_PROCESS: 'false',
      REDGE_PRIVATE_AUTO_UPLOAD: course + ':' + video,
    });
    try {
      expect(selectProcessors('redge-video-processing', false)).toEqual([RedgeVideoProcessor]);
      const findUnique = jest.fn().mockResolvedValue({ videoId: 'unrelated', status: 'QUEUED' });
      const findFirst = jest.fn().mockResolvedValue(null);
      const processor = new RedgeVideoProcessor(
        { redgeDashAsset: { findUnique }, video: { findFirst } } as never,
        null as never, config as never, null as never,
      );
      const job = { id: generationId, data: { generationId } };
      await expect(processor.process(job as never)).rejects.toThrow('outside the active private upload scope');
      expect(findFirst).not.toHaveBeenCalled();
      findUnique.mockResolvedValue({ videoId: video, status: 'QUEUED', sourceKey: 'old-source' });
      await expect(processor.process(job as never)).rejects.toThrow('outside the active private upload scope');
      expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: video, sourceKey: 'old-source' }),
      }));
    } finally {
      environment.restore();
    }
  });
});
