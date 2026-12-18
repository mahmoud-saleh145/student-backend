import { SectionsService } from '../../src/modules/sections/sections.service';

/**
 * The staff curriculum (`GET /admin/courses/:id/sections`) reports each lecture
 * video's web (Gumlet) `status` and mobile (HLS) `mobileStatus` side by side,
 * each read from its own column, for an owned video and for a reused one.
 */

const COURSE = 'course_1';

function service(lessons: unknown[]) {
  const findMany = jest.fn(async () => [
    {
      id: 'sec_1',
      courseId: COURSE,
      title: 'Before midterm',
      sortOrder: 1,
      status: 'PUBLISHED',
      deletedAt: null,
      _count: { lessons: lessons.length },
      lessons,
    },
  ]);
  const prisma = { courseSection: { findMany } };
  const access = { staffMayViewCourse: jest.fn(async () => true) };
  const svc = new SectionsService(prisma as never, access as never, {} as never, {} as never);
  return { svc, findMany };
}

const lesson = (id: string, extra: Record<string, unknown>) => ({
  id,
  sectionId: 'sec_1',
  courseId: COURSE,
  title: id,
  description: null,
  kind: 'VIDEO',
  sortOrder: 1,
  status: 'PUBLISHED',
  isPreview: false,
  durationSeconds: 0,
  deletedAt: null,
  videoLinks: [],
  _count: { attachments: 0 },
  video: null,
  ...extra,
});

const video = (id: string, status: string, mobileStatus: string, extra: Record<string, unknown> = {}) => ({
  id,
  status,
  mobileStatus,
  durationSeconds: 1800,
  deletedAt: null,
  processingError: null,
  updatedAt: new Date('2026-11-23T20:00:00Z'),
  lessonId: 'les_owned',
  ...extra,
});

describe('staff sections list: web and mobile status side by side', () => {
  it('asks the database for mobileStatus on both the owned and the reused video', async () => {
    const { svc, findMany } = service([]);
    await svc.listForCourse(COURSE, { id: 'u_admin', role: 'ADMIN' as never });
    const include = (findMany.mock.calls[0] as unknown as [{ include: { lessons: { include: Record<string, { select: Record<string, unknown> }> } } }])[0]
      .include.lessons.include;
    expect(include.video!.select).toMatchObject({ status: true, mobileStatus: true });
    const linked = include.videoLinks as unknown as { select: { video: { select: Record<string, unknown> } } };
    expect(linked.select.video.select).toMatchObject({ status: true, mobileStatus: true });
  });

  it('an owned video: web FAILED and mobile READY are reported independently', async () => {
    const { svc } = service([lesson('les_owned', { video: video('v1', 'FAILED', 'READY') })]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({ id: 'v1', status: 'FAILED', mobileStatus: 'READY' });
  });

  it('a reused video carries its own mobileStatus too', async () => {
    const reused = video('v2', 'READY', 'QUEUED', { courseId: 'course_other', lessonId: 'les_other' });
    const { svc } = service([
      // A lecture's videoLinks are its OWN rows: the link's lessonId is always
      // this lecture. The reuse is visible only on the video's origin lessonId.
      lesson('les_here', { videoLinks: [{ lessonId: 'les_here', video: reused }] }),
    ]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({ id: 'v2', status: 'READY', mobileStatus: 'QUEUED', reused: true });
    expect(section!.lessons[0]).toMatchObject({ videoCount: 1, videoReused: true, videoSourceCourseId: 'course_other' });
  });

  it('a lecture whose own upload was deleted shows the reused video, not the tombstone', async () => {
    // Production shape of 2026-12-17: the lecture still owns a soft-deleted
    // upload (the query filters its link out) and reuses a live asset from a
    // lecture in the same course.
    const tombstone = video('v_deleted', 'ARCHIVED', 'NONE', { lessonId: 'les_here', deletedAt: new Date('2026-12-16T21:57:00Z') });
    const reused = video('v_shared', 'READY', 'READY', { durationSeconds: 4407, courseId: COURSE, lessonId: 'les_source' });
    const { svc } = service([
      lesson('les_here', { video: tombstone, videoLinks: [{ lessonId: 'les_here', video: reused }] }),
    ]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({
      id: 'v_shared', status: 'READY', mobileStatus: 'READY', durationSeconds: 4407, reused: true,
    });
    expect(section!.lessons[0]).toMatchObject({ videoCount: 1, videoReused: true, videoSourceCourseId: COURSE });
  });

  it('a reused video whose origin lecture detached it (lessonId null) is still shown', async () => {
    const orphaned = video('v_orphan', 'READY', 'READY', { courseId: COURSE, lessonId: null });
    const { svc } = service([lesson('les_here', { videoLinks: [{ lessonId: 'les_here', video: orphaned }] })]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({ id: 'v_orphan', reused: true });
  });

  it('a directly uploaded video is still reported as owned, not reused', async () => {
    const owned = video('v_own', 'READY', 'READY', { lessonId: 'les_owned' });
    const { svc } = service([
      lesson('les_owned', {
        video: owned,
        // The owning lecture also has its own link row to the same asset.
        videoLinks: [{ lessonId: 'les_owned', video: { ...owned, courseId: COURSE } }],
      }),
    ]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({ id: 'v_own', reused: false });
    expect(section!.lessons[0]).toMatchObject({ videoCount: 1, videoReused: false, videoSourceCourseId: null });
  });

  it('a lecture with no live video reports none', async () => {
    const tombstone = video('v_deleted', 'ARCHIVED', 'NONE', { lessonId: 'les_here', deletedAt: new Date() });
    const { svc } = service([lesson('les_here', { video: tombstone })]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]).toMatchObject({ video: null, videoCount: 0, videoReused: false });
  });

  it('asks only for links to live videos, in a stable order', async () => {
    const { svc, findMany } = service([]);
    await svc.listForCourse(COURSE, { id: 'u_admin', role: 'ADMIN' as never });
    const include = (findMany.mock.calls[0] as unknown as [{ include: { lessons: { include: Record<string, unknown> } } }])[0]
      .include.lessons.include;
    expect(include.videoLinks).toMatchObject({
      where: { video: { deletedAt: null } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  });

  it('NONE stays NONE (never inferred from the web status)', async () => {
    const { svc } = service([lesson('les_owned', { video: video('v3', 'READY', 'NONE') })]);
    const [section] = await svc.listForCourse(COURSE);
    expect(section!.lessons[0]!.video).toMatchObject({ status: 'READY', mobileStatus: 'NONE' });
  });
});
