import { Injectable, Optional } from '@nestjs/common';
import {
  AuditAction,
  ContentStatus,
  type Prisma,
  type UserRole,
  VideoStatus,
} from '@prisma/client';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService, notDeleted } from '../../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CourseAccessService } from '../courses/course-access.service';
import { CoursesService } from '../courses/courses.service';
import { NewVideoAnnouncer } from '../videos/new-video-announcer.service';

/**
 * Dynamic course structure.
 *
 * There is no fixed semester model anywhere in this service. A course has an
 * ordered list of sections whose titles are free text chosen at authoring
 * time — "Before Midterm", "Unit 3", "Part 4" are all just strings. The only
 * structural rule is that `sortOrder` is unique and contiguous within a
 * course, which `reorder()` maintains.
 *
 * "Contiguous" is a statement about LIVE sections. A soft-deleted section keeps
 * its row, and `@@unique([courseId, sortOrder])` covers that row too, so it is
 * moved off the positive number line instead - see `vacateDeletedPositions()`.
 */
@Injectable()
export class SectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CourseAccessService,
    private readonly courses: CoursesService,
    private readonly audit: AuditService,
    // Optional so the tests that build this service positionally keep working.
    @Optional() private readonly announcer?: NewVideoAnnouncer,
  ) {}

  /**
   * The authoring view of a course's structure.
   *
   * The dashboard used to read lectures from the student endpoint
   * (`GET /courses/:id/sections`), which has the student shape: no lecture
   * status, no video, no way to see an archived lecture again. So a lecture
   * that was archived vanished with no restore path, a DRAFT lecture looked
   * identical to a published one, and nothing said students could not see it.
   * This returns every non-deleted lecture with its status, its live video and
   * a real video count.
   */
  async listForCourse(courseId: string, actor?: { id: string; role: UserRole }) {
    if (actor && !(await this.access.staffMayViewCourse(actor.id, actor.role, courseId))) {
      throw new AppException(ErrorCode.NOT_COURSE_TEACHER, {
        message: 'You are not assigned to this course',
      });
    }

    const sections = await this.prisma.courseSection.findMany({
      where: { courseId, ...notDeleted },
      orderBy: { sortOrder: 'asc' },
      include: {
        _count: { select: { lessons: { where: { deletedAt: null } } } },
        lessons: {
          where: notDeleted,
          orderBy: { sortOrder: 'asc' },
          include: {
            // The owning (upload-origin) video, which is what `video` means for
            // a lecture that has one.
            video: {
              select: {
                id: true,
                status: true,
                // The mobile (HLS) pipeline's own state, shown beside `status`
                // (the web/Gumlet pipeline) so neither is read as the other.
                mobileStatus: true,
                durationSeconds: true,
                deletedAt: true,
                processingError: true,
                updatedAt: true,
                lessonId: true,
              },
            },
            // Attachment rows, so a reused asset can be reported as such instead
            // of masquerading as a fresh upload to this lecture.
            videoLinks: {
              // Links to deleted videos (an upload that was later removed) are
              // skipped here, so they can never hide a live reused asset.
              where: { video: { deletedAt: null } },
              // Deterministic when a lecture holds more than one live link.
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: {
                lessonId: true,
                video: {
                  select: {
                    id: true,
                    lessonId: true,
                    courseId: true,
                    status: true,
                    mobileStatus: true,
                    durationSeconds: true,
                    processingError: true,
                    updatedAt: true,
                  },
                },
              },
            },
            _count: { select: { attachments: { where: { deletedAt: null } } } },
          },
        },
      },
    });

    return sections.map(({ lessons, ...section }) => ({
      ...section,
      lessons: lessons.map(({ video, videoLinks, _count, ...lesson }) => {
        const ownedLive = video && !video.deletedAt ? video : null;

        // Prefer the lecture's OWN video; otherwise fall back to a reused
        // attachment. `reused` is what tells the UI to say "reused video"
        // rather than implying the file was uploaded here. Both cases are a
        // real, attached video with its real metadata - the same row, the same
        // duration, the same processing status.
        //
        // `videoLinks` are THIS lecture's own attachment rows, so every one has
        // `link.lessonId === lesson.id`. What makes an attachment a reuse is
        // that the VIDEO was uploaded to another lecture (`video.lessonId`,
        // null once its origin lecture detached it). Comparing the link's own
        // lessonId - as this used to - never matched, so every reused lecture
        // reported `video: null` and the dashboard showed no statuses for it.
        const reused = !ownedLive
          ? videoLinks.find((link) => link.video.lessonId !== lesson.id)?.video ?? null
          : null;

        const shown = ownedLive ?? reused;

        return {
          ...lesson,
          attachmentCount: _count.attachments,
          // 0 or 1: a lecture has at most one attached video. Derived from the
          // relations, never from a stored counter.
          videoCount: shown ? 1 : 0,
          /**
           * True when this lecture is showing a file that was uploaded
           * somewhere else. Purely informational - the UI uses it to avoid
           * claiming a fresh upload happened.
           */
          videoReused: reused !== null,
          videoSourceCourseId: reused ? reused.courseId : null,
          video: shown
            ? {
                id: shown.id,
                // Web (Gumlet) pipeline.
                status: shown.status,
                // Mobile (self-hosted HLS) pipeline; independent of `status`.
                mobileStatus: shown.mobileStatus,
                durationSeconds: shown.durationSeconds,
                processingError: shown.processingError,
                updatedAt: shown.updatedAt,
                reused: reused !== null,
              }
            : null,
        };
      }),
    }));
  }

  async create(
    courseId: string,
    input: {
      title: string;
      titleAr?: string;
      description?: string;
      sortOrder?: number;
      unlocksAt?: string;
      status?: ContentStatus;
    },
    actor: { id: string; role: UserRole },
  ) {
    await this.access.assertCanManageCourse(actor.id, actor.role, courseId, 'content');

    const section = await this.prisma.$transaction(async (tx) => {
      // Append by default. An explicit sortOrder shifts everything at or after
      // that position, so inserting "Midterm Revision" between two units does
      // not need a separate reorder call.
      const last = await tx.courseSection.findFirst({
        where: { courseId, ...notDeleted },
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });

      const lastLive = last?.sortOrder ?? 0;
      const target = input.sortOrder ?? lastLive + 1;

      // `last` is read from live rows only, so `target` can be a position a
      // soft-deleted section still holds - which is what answered 409 on a
      // course whose sections had all been deleted. The positions this request
      // is about to give to a live section are `target` for the new one and,
      // on an explicit insert, everything up to `lastLive + 1` for the block
      // shifted below.
      await this.vacateDeletedPositions(tx, courseId, target, Math.max(target, lastLive + 1));

      if (input.sortOrder !== undefined) {
        // Two-phase shift: move the block out to negative space first, because
        // (courseId, sortOrder) is unique and a naive increment collides.
        await tx.$executeRaw`
          UPDATE course_sections
          SET "sortOrder" = -("sortOrder" + 1)
          WHERE "courseId" = ${courseId} AND "sortOrder" >= ${target} AND "deletedAt" IS NULL
        `;
        // Live rows only - exactly the set the statement above made negative.
        // Parked soft-deleted sections are negative too and must stay there.
        await tx.$executeRaw`
          UPDATE course_sections
          SET "sortOrder" = -"sortOrder"
          WHERE "courseId" = ${courseId} AND "sortOrder" < 0 AND "deletedAt" IS NULL
        `;
      }

      return tx.courseSection.create({
        data: {
          courseId,
          title: input.title.trim(),
          titleAr: input.titleAr?.trim(),
          description: input.description?.trim(),
          sortOrder: target,
          status: input.status ?? ContentStatus.PUBLISHED,
          unlocksAt: input.unlocksAt ? new Date(input.unlocksAt) : null,
        },
      });
    });

    await this.courses.recountCourse(courseId);

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.CREATE,
      entity: 'course_section',
      entityId: section.id,
      after: { courseId, title: section.title, sortOrder: section.sortOrder },
    });

    return section;
  }

  async update(
    sectionId: string,
    input: {
      title?: string;
      titleAr?: string;
      description?: string;
      status?: ContentStatus;
      unlocksAt?: string | null;
    },
    actor: { id: string; role: UserRole },
  ) {
    const section = await this.requireSection(sectionId);
    await this.access.assertCanManageCourse(actor.id, actor.role, section.courseId, 'content');

    const updated = await this.prisma.courseSection.update({
      where: { id: sectionId },
      data: {
        title: input.title?.trim(),
        titleAr: input.titleAr?.trim(),
        description: input.description?.trim(),
        status: input.status,
        unlocksAt:
          input.unlocksAt === null
            ? null
            : input.unlocksAt
              ? new Date(input.unlocksAt)
              : undefined,
      },
    });

    if (input.status) await this.courses.recountCourse(section.courseId);

    // The section has just been PUBLISHED: lectures in it whose "new video"
    // notification was waiting only for that are settled now (bounded, and
    // each still checked on its own). Sends nothing unless one is owed.
    if (section.status !== ContentStatus.PUBLISHED && updated.status === ContentStatus.PUBLISHED) {
      await this.announcer?.settleForSection(sectionId);
    }

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.UPDATE,
      entity: 'course_section',
      entityId: sectionId,
      before: { title: section.title, status: section.status },
      after: { title: updated.title, status: updated.status },
    });

    return updated;
  }

  /**
   * Reorders the whole course in one call.
   *
   * Takes the complete ordered id list rather than a move-one-item delta:
   * a drag-and-drop UI already knows the final order, and applying it as a
   * single set avoids the intermediate states where two sections briefly share
   * a position.
   */
  async reorder(
    courseId: string,
    sectionIds: string[],
    actor: { id: string; role: UserRole },
  ) {
    await this.access.assertCanManageCourse(actor.id, actor.role, courseId, 'content');

    const existing = await this.prisma.courseSection.findMany({
      where: { courseId, ...notDeleted },
      select: { id: true },
    });

    const existingIds = new Set(existing.map((s) => s.id));
    if (sectionIds.length !== existingIds.size || !sectionIds.every((id) => existingIds.has(id))) {
      throw AppException.validation({
        sectionIds: ['must contain exactly the current section ids of this course'],
      });
    }

    await this.prisma.$transaction(async (tx) => {
      // Park everything in negative space so the unique constraint can't be
      // violated mid-update, then write the final positions.
      await tx.$executeRaw`
        UPDATE course_sections SET "sortOrder" = -"sortOrder" - 1000
        WHERE "courseId" = ${courseId} AND "deletedAt" IS NULL
      `;

      // The final positions are 1..N. A soft-deleted section holding one of
      // them would collide with the live section written there. Done after the
      // park, not before it, so nothing is added between reading the list of
      // sections above and the statement that takes hold of them.
      await this.vacateDeletedPositions(tx, courseId, 1, sectionIds.length);

      for (const [index, id] of sectionIds.entries()) {
        await tx.courseSection.update({
          where: { id },
          data: { sortOrder: index + 1 },
        });
      }
    });

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.UPDATE,
      entity: 'course',
      entityId: courseId,
      after: { reorderedSections: sectionIds },
    });

    return this.listForCourse(courseId);
  }

  /**
   * Soft delete. A section with lessons that students have watched is never
   * removed outright — watch history references those lessons.
   */
  async remove(sectionId: string, actor: { id: string; role: UserRole }) {
    const section = await this.requireSection(sectionId);
    await this.access.assertCanManageCourse(actor.id, actor.role, section.courseId, 'content');

    const liveLessons = await this.prisma.lesson.count({
      where: { sectionId, deletedAt: null },
    });

    // Removing a section removes every lecture inside it, so it has to clear
    // the same bar `LessonsService.remove` does. Without this, the platform's
    // "teachers may delete lectures" switch was bypassable by deleting the
    // section instead — the dashboard hides the per-lecture button when the
    // switch is off, but the section button was never gated, and the API is
    // the boundary that counts.
    if (liveLessons > 0) {
      await this.access.assertTeacherCapability(actor.role, 'deleteLectures');
    }

    const watched = await this.prisma.watchProgress.count({
      where: { lesson: { sectionId } },
    });

    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.courseSection.update({
        where: { id: sectionId },
        data: { deletedAt: now, status: ContentStatus.ARCHIVED },
      });
      await tx.lesson.updateMany({
        where: { sectionId, deletedAt: null },
        data: { deletedAt: now, status: ContentStatus.ARCHIVED },
      });

      // Mirrors `LessonsService.remove`. The video rows are retained because
      // watch events reference them and storage cleanup is a separate audited
      // job, but they must stop being streamable.
      //
      // EXCEPT a shared asset. One `Video` row can be attached to lectures in
      // several sections and courses, and archiving it here would take every
      // OTHER section's playback down as a side effect of deleting an unrelated
      // one. Only an asset with no remaining live attachment may be archived.
      const sectionVideos = await tx.video.findMany({
        where: { lesson: { sectionId } },
        select: { id: true, lessonLinks: { select: { lessonId: true } } },
      });

      const sectionLessonIds = await tx.lesson.findMany({
        where: { sectionId },
        select: { id: true },
      });
      const lessonIdsInSection = new Set(sectionLessonIds.map((l) => l.id));

      const orphans = sectionVideos
        .filter((v) => v.lessonLinks.every((link) => lessonIdsInSection.has(link.lessonId)))
        .map((v) => v.id);

      if (orphans.length > 0) {
        await tx.video.updateMany({
          where: { id: { in: orphans } },
          data: { status: VideoStatus.ARCHIVED },
        });
      }

      // A ticket already issued keeps playing until it lapses, which meant a
      // student could carry on watching a section that had just been removed.
      await tx.playbackTicket.updateMany({
        where: { lesson: { sectionId }, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: now, revokedReason: 'Section deleted' },
      });

      // The row soft-deleted above still holds `section.sortOrder`, and the
      // statement below moves the next live section onto exactly that
      // position - so removing any section that had a live one after it
      // violated the unique index and rolled the whole delete back. Give the
      // position up first (and any other deleted row sitting between here and
      // the last live section, which the same shift would run into).
      const lastLive = await tx.courseSection.findFirst({
        where: { courseId: section.courseId, ...notDeleted },
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });
      await this.vacateDeletedPositions(
        tx,
        section.courseId,
        section.sortOrder,
        Math.max(section.sortOrder, lastLive?.sortOrder ?? 0),
      );

      // Close the gap so ordering stays contiguous. In two statements, like the
      // shift in `create()`: Postgres checks the unique index row by row, so a
      // single `"sortOrder" - 1` over several rows succeeds or fails with the
      // order the rows happen to be visited in (3 -> 2 while 2 is still there).
      await tx.$executeRaw`
        UPDATE course_sections SET "sortOrder" = -("sortOrder" - 1)
        WHERE "courseId" = ${section.courseId}
          AND "sortOrder" > ${section.sortOrder}
          AND "deletedAt" IS NULL
      `;
      // Live rows only - exactly the set the statement above made negative.
      await tx.$executeRaw`
        UPDATE course_sections SET "sortOrder" = -"sortOrder"
        WHERE "courseId" = ${section.courseId} AND "sortOrder" < 0 AND "deletedAt" IS NULL
      `;
    });

    await this.courses.recountCourse(section.courseId);

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.DELETE,
      entity: 'course_section',
      entityId: sectionId,
      note: watched > 0 ? `Soft-deleted; ${watched} watch records preserved` : 'Soft-deleted',
    });

    return { ok: true, preservedWatchRecords: watched };
  }

  /**
   * Moves the soft-deleted sections of ONE course off the positions
   * `from..to`, which the caller is about to give to live sections.
   *
   * `@@unique([courseId, sortOrder])` is not partial: the index
   * (`course_sections_courseId_sortOrder_key`) covers every row, soft-deleted
   * ones included, and a deleted section keeps its row. Left where it was, it
   * holds a position that every reader and every live-only query here believes
   * is free.
   *
   * A row is parked below every position any row of the course holds:
   * `LEAST(lowest position in the course, -1000000000) - 1 - own position`.
   * That is strictly below every existing row, and distinct for each row moved
   * by the same statement, so it cannot collide - including when the same
   * position is deleted, reused and deleted again, which a spot derived from
   * the position alone (`-"sortOrder" - 1000`) cannot survive. It is also far
   * below the temporary negatives `create()` and `reorder()` write
   * (`-(n + 1)`, `-n - 1000`).
   *
   * Only rows with `deletedAt` set are touched, only in this course, only in
   * the range given, and each at most once: a parked row is negative and no
   * range starts below 1. No reader sees a deleted section, and nothing
   * restores one, so its position carries no meaning once it is deleted.
   */
  private async vacateDeletedPositions(
    tx: Prisma.TransactionClient,
    courseId: string,
    from: number,
    to: number,
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE course_sections
      SET "sortOrder" = (
            SELECT LEAST(MIN("sortOrder"), -1000000000)
            FROM course_sections
            WHERE "courseId" = ${courseId}
          ) - 1 - "sortOrder"
      WHERE "courseId" = ${courseId}
        AND "deletedAt" IS NOT NULL
        AND "sortOrder" >= ${from}
        AND "sortOrder" <= ${to}
    `;
  }

  private async requireSection(sectionId: string) {
    const section = await this.prisma.courseSection.findFirst({
      where: { id: sectionId, ...notDeleted },
    });
    if (!section) throw AppException.notFound('Section', sectionId);
    return section;
  }
}
