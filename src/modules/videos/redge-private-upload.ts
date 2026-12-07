import type { Prisma } from '@prisma/client';

export function redgePrivateUploadScope(value: unknown) {
  if (typeof value !== 'string' || !/^c[a-z0-9]{24}:c[a-z0-9]{24}$/.test(value)) return;
  const [courseId, videoId] = value.split(':');
  return { courseId, videoId };
}

export function redgePrivateUploadFilter(scope: NonNullable<ReturnType<typeof redgePrivateUploadScope>>): Prisma.VideoWhereInput {
  return {
    id: scope.videoId,
    courseId: scope.courseId,
    deletedAt: null,
    status: { not: 'ARCHIVED' },
    course: { status: 'HIDDEN', deletedAt: null },
    lesson: { courseId: scope.courseId },
    lessonLinks: { none: { lesson: { courseId: { not: scope.courseId } } } },
  };
}
