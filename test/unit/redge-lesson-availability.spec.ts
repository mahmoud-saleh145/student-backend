import { ConfigService } from '@nestjs/config';
import { LessonsService } from '../../src/modules/lessons/lessons.service';

describe('Lesson metadata for recovered Redge video', () => {
  const video = {
    id: 'video', status: 'FAILED', sourceKey: 'current-source', deletedAt: null,
    renditions: [], captions: [], durationSeconds: 100,
  };
  const lesson = {
    id: 'lesson', courseId: 'course', sectionId: 'section', status: 'PUBLISHED',
    section: { status: 'PUBLISHED' }, course: {}, attachments: [], video, videoLinks: [],
  };
  const generation = {
    id: 'generation', objectPrefix: 'dash/video/generation', rootId: 'r1', heights: [480, 720],
  };
  const web = {
    mobileHls: false,
    redgeUserAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0',
  };

  function setup(asset: typeof generation | null = generation, extraConfig = {}) {
    const findFirst = jest.fn(async () => asset);
    const prisma = {
      lesson: { findFirst: async () => lesson, findMany: async () => [] },
      watchProgress: { findUnique: async () => null },
      redgeDashAsset: { findFirst },
    };
    const access = {
      assertContentAccess: jest.fn(async () => undefined),
      assertSectionAccessible: jest.fn(async () => undefined),
    };
    const config = new ConfigService({
      REDGE_WIDEVINE_ENABLED: 'true', REDGE_ROLLOUT_READY: 'true',
      REDGE_KEY_ROOT_R1: Buffer.alloc(32).toString('base64url'), ...extraConfig,
    });
    return { service: new LessonsService(prisma as never, access as never, {} as never, {} as never, undefined, config), findFirst, access };
  }

  it('offers Watch when the current source has a published, routable generation', async () => {
    const { service, findFirst } = setup();
    const detail = await service.detail('lesson', 'student', 'STUDENT', web);
    expect(detail.video?.status).toBe('READY');
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ videoId: 'video', status: 'READY', sourceKey: 'current-source', publishedAt: { not: null } }),
    }));
  });

  it('keeps the provider failure when the generation is missing or excluded', async () => {
    for (const { service } of [setup(null), setup(generation, { REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS: 'video' })]) {
      const detail = await service.detail('lesson', 'student', 'STUDENT', web);
      expect(detail.video?.status).toBe('FAILED');
    }
  });

  it('keeps the provider failure on incompatible clients', async () => {
    const { service, findFirst } = setup();
    const safari = { ...web, redgeUserAgent: 'Safari/605.1' };
    const detail = await service.detail('lesson', 'student', 'STUDENT', safari);
    expect(detail.video?.status).toBe('FAILED');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('checks entitlement before looking up a Redge generation', async () => {
    const { service, findFirst, access } = setup();
    access.assertContentAccess.mockRejectedValueOnce(new Error('not enrolled'));
    await expect(service.detail('lesson', 'student', 'STUDENT', web)).rejects.toThrow('not enrolled');
    expect(findFirst).not.toHaveBeenCalled();
  });
});

