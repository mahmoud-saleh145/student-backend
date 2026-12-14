import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AuditAction,
  ContentStatus,
  type LessonKind,
  UserRole,
  VideoStatus,
} from '@prisma/client';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { PrismaService, notDeleted } from '../../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CourseAccessService } from '../courses/course-access.service';
import { CoursesService } from '../courses/courses.service';
import { isConfiguredRedgeRoot, publishedRedgeAssetWhere, redgeAssetCanPlay, redgePlaybackRollout } from '../playback/redge-availability';
import { NewVideoAnnouncer } from '../videos/new-video-announcer.service';
import { studentFacingVideoStatus } from '../videos/pipeline-state';
import { orderSharedLectureCandidates } from '../videos/shared-lecture-order';
import {
  toAttachment,
  toCompletionRule,
  toWatchProgress,
} from '../courses/course.serializer';

/**
 * Lessons.
 *
 * The student-facing `detail()` is the gate that matters here: it enforces
 * access before returning anything, and it returns video METADATA only. There
 * is no field on the response that can be turned into a playable URL — that
 * requires a separate, authorized ticket request.
 */
type LessonClient = { mobileHls: boolean; redgeUserAgent?: string | null };

@Injectable()
export class LessonsService {
  private readonly logger = new Logger(LessonsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CourseAccessService,
    private readonly courses: CoursesService,
    private readonly audit: AuditService,
    // Optional so the tests that build this service positionally keep working.
    @Optional() private readonly announcer?: NewVideoAnnouncer,
    @Optional() private readonly config?: ConfigService,
  ) {}

  // ---------------------------------------------------------------------------
  // Student read
  // ---------------------------------------------------------------------------

  private async hasPlayableRedgeGeneration(video: { id: string; sourceKey: string | null }, userAgent?: string | null) {
    if (!this.config || !userAgent || !redgePlaybackRollout(this.config, video.id, userAgent).eligible) return false;

    const asset = await this.prisma.redgeDashAsset.findFirst({
      where: publishedRedgeAssetWhere(video.id, video.sourceKey),
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      select: { id: true, objectPrefix: true, rootId: true, heights: true },
    });
    return !!asset && redgeAssetCanPlay(asset, video.id, null) && isConfiguredRedgeRoot(this.config, asset.rootId);
  }

  /**
   * `client.mobileHls` says the caller is a native app that the mobile HLS
   * pipeline serves. It changes exactly one thing: which `video.status` is
   * reported (see `studentFacingVideoStatus`). Access is not affected.
   */
  async detail(lessonId: string, userId: string, role: UserRole, client: LessonClient = { mobileHls: false }) {
    const lesson = await this.prisma.lesson.findFirst({
      where: { id: lessonId, ...notDeleted },
      include: {
        video: {
          include: {
            renditions: { orderBy: { height: 'asc' } },
            captions: true,
          },
        },
        // A lecture can ATTACH a video it does not own (the same uploaded asset
        // reused in another course). `video` above only resolves the owning
        // lecture's row, so without this a destination lecture would report
        // `video: null` and offer the student no way to play anything.
        videoLinks: {
          where: { video: notDeleted },
          select: { video: { include: { renditions: { orderBy: { height: 'asc' } }, captions: true } } },
        },
        attachments: { where: notDeleted, orderBy: { sortOrder: 'asc' } },
        course: {
          select: {
            id: true,
            status: true,
            completionRuleType: true,
            completionThreshold: true,
            completionRequireContiguous: true,
          },
        },
        section: { select: { id: true, status: true, unlocksAt: true, sortOrder: true } },
      },
    });

    if (!lesson) throw AppException.notFound('Lesson', lessonId);

    // A student only reaches a published lecture in a published section. The
    // section check was missing: hiding a section removed it from the course
    // outline but its lectures stayed openable (and playable) by id, and the
    // next/previous pointers still led into it.
    if (
      role === UserRole.STUDENT &&
      (lesson.status !== ContentStatus.PUBLISHED ||
        lesson.section.status !== ContentStatus.PUBLISHED)
    ) {
      throw AppException.notFound('Lesson', lessonId);
    }

    // Access check. Preview lessons are the documented exception.
    await this.access.assertContentAccess({
      userId,
      role,
      courseId: lesson.courseId,
      allowPreview: true,
      isPreviewContent: lesson.isPreview,
    });

    // Section-scoped entitlement. A student holding only a section code may
    // reach a lesson id in another section by guessing it; this is where that
    // is refused. Preview lessons stay open, as they are everywhere else.
    if (role === UserRole.STUDENT && !lesson.isPreview) {
      await this.access.assertSectionAccessible({
        userId,
        courseId: lesson.courseId,
        sectionId: lesson.sectionId,
      });
    }

    // Drip release is enforced server-side too, not just hidden in the UI.
    if (
      lesson.section.unlocksAt &&
      lesson.section.unlocksAt.getTime() > Date.now() &&
      !lesson.isPreview &&
      role === UserRole.STUDENT
    ) {
      throw new AppException(ErrorCode.NOT_ENROLLED, {
        message: 'This section has not been released yet',
        details: { unlocksAt: lesson.section.unlocksAt.toISOString() },
      });
    }

    const [progress, siblings] = await Promise.all([
      this.prisma.watchProgress.findUnique({
        where: { userId_lessonId: { userId, lessonId } },
      }),
      this.orderedLessons(lesson.courseId),
    ]);

    const index = siblings.findIndex((s) => s.id === lesson.id);

    // A deleted video keeps its row (watch events reference it) and the
    // lesson↔video relation is one-to-one, so the relation still resolves to
    // the tombstone. It must read as "no video", not as a playable one.
    const owned = lesson.video && !lesson.video.deletedAt ? lesson.video : null;
    // Fall back to an ATTACHED asset when this lecture does not own one.
    const reused = owned ? null : lesson.videoLinks[0]?.video ?? null;
    const video = owned ?? reused;
    // Whether this lecture OWNS the asset rather than borrowing it. Purely
    // informational for the client; authorisation is decided at ticket time
    // against the resolved lesson, never from this flag.
    const videoReused = video !== null && owned === null;
    const videoStatus = video ? studentFacingVideoStatus(video, client) : null;
    const redgeReady = video && role === UserRole.STUDENT && videoStatus !== VideoStatus.READY &&
      video.status !== VideoStatus.ARCHIVED && video.status !== VideoStatus.UPLOADING &&
      await this.hasPlayableRedgeGeneration(video, client.redgeUserAgent);

    return {
      id: lesson.id,
      sectionId: lesson.sectionId,
      courseId: lesson.courseId,
      title: lesson.title,
      description: lesson.description,
      kind: lesson.kind,
      order: lesson.sortOrder,
      durationSeconds: lesson.durationSeconds || video?.durationSeconds || 0,
      isPreview: lesson.isPreview,
      locked: false,
      attachmentCount: lesson.attachments.length,
      progress: toWatchProgress(progress),

      // Metadata only — deliberately no URL. See PlaybackService.
      video: video
        ? {
            id: video.id,
            lessonId: lesson.id,
            courseId: lesson.courseId,
            assetId: video.id,
            durationSeconds: video.durationSeconds,
            thumbnailUrl: null,
            availableQualities: video.renditions.map((r) => `${r.height}p`),
            hasCaptions: video.captions.length > 0,
            captionLanguages: video.captions.map((c) => c.language),
            // Show Watch when this client's independent web or mobile rendition is available.
            status: redgeReady ? VideoStatus.READY : videoStatus,
            /**
             * True when this lecture is showing a file uploaded elsewhere. The
             * SAME asset, not a copy: the id above is the real video id, so the
             * client must send this `lesson.id` when it asks for a ticket.
             */
            reused: videoReused,
          }
        : null,

      attachments: lesson.attachments.map((a) => toAttachment(a, true)),
      nextLessonId: index >= 0 ? (siblings[index + 1]?.id ?? null) : null,
      previousLessonId: index > 0 ? (siblings[index - 1]?.id ?? null) : null,
      // The player route is addressed by video id, so it is supplied directly
      // rather than left for the client to derive from the lesson id.
      nextVideoId: index >= 0 ? (siblings[index + 1]?.videoId ?? null) : null,
      previousVideoId: index > 0 ? (siblings[index - 1]?.videoId ?? null) : null,
      completionRule: toCompletionRule(lesson, lesson.course),
    };
  }

  /**
   * Course-wide lesson order, flattened across sections.
   *
   * Needed for prev/next navigation, which crosses section boundaries — the
   * student expects "next" at the end of Unit 1 to open the first lesson of
   * Unit 2, not to dead-end.
   *
   * Each entry carries the lesson's video id as well, because the player route
   * is addressed by video id. Returning only lesson ids would force the client
   * to reconstruct one, and there is no derivable relationship between the two
   * — they are independent identifiers.
   */
  private async orderedLessons(
    courseId: string,
  ): Promise<{ id: string; videoId: string | null }[]> {
    const rows = await this.prisma.lesson.findMany({
      where: {
        courseId,
        ...notDeleted,
        status: ContentStatus.PUBLISHED,
        section: { deletedAt: null, status: ContentStatus.PUBLISHED },
      },
      orderBy: [{ section: { sortOrder: 'asc' } }, { sortOrder: 'asc' }],
      select: {
        id: true,
        video: { select: { id: true, deletedAt: true } },
        // Reused assets count too. Without this, prev/next returned null for
        // every lecture that borrows a video, so autoplay silently dead-ended
        // at exactly the lectures that use sharing.
        videoLinks: {
          where: { video: notDeleted },
          select: { video: { select: { id: true, deletedAt: true } } },
          take: 1,
        },
      },
    });
    return rows.map((r) => {
      const owned = r.video && !r.video.deletedAt ? r.video.id : null;
      const attached = r.videoLinks[0]?.video;
      const reused = owned ?? (attached && !attached.deletedAt ? attached.id : null);
      return { id: r.id, videoId: reused };
    });
  }

  /**
   * Resolves a video id to the lesson it should be played as.
   *
   * Exists because the mobile player route is entered with a video id but
   * needs lesson metadata (title, completion rule, next lesson).
   *
   * A video asset can be attached to several lectures, so a bare video id is no
   * longer enough to identify one. When the caller says which lesson it is
   * playing (`lessonId`) that is honoured - but only if the asset really is
   * attached to it. When it is not supplied, a video with exactly one attachment
   * resolves unambiguously; anything else is refused rather than guessed, because
   * returning the wrong lesson would hand back another course's metadata and
   * completion rules.
   */
  async byVideoId(
    videoId: string,
    userId: string,
    role: UserRole,
    lessonId?: string,
    client: LessonClient = { mobileHls: false },
  ) {
    const video = await this.prisma.video.findFirst({
      where: { id: videoId, ...notDeleted },
      select: {
        lessonId: true,
        lessonLinks: {
          where: { lesson: { ...notDeleted } },
          // Deterministic order for the no-hint case below.
          orderBy: { createdAt: 'asc' },
          select: { lessonId: true, lesson: { select: { courseId: true } } },
        },
      },
    });
    if (!video) throw AppException.notFound('Video', videoId);

    const attached = new Set(video.lessonLinks.map((link) => link.lessonId));

    if (lessonId) {
      if (!attached.has(lessonId)) {
        throw new AppException(ErrorCode.PLAYBACK_DENIED, {
          message: 'This video is not attached to the requested lesson',
        });
      }
      return this.detail(lessonId, userId, role, client);
    }

    if (attached.size === 0) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'This video is not attached to any lesson',
      });
    }

    if (attached.size === 1) {
      return this.detail([...attached][0], userId, role, client);
    }

    // Shared asset and no hint (the native app and older web builds never send
    // one): the FIRST lecture that `detail()` lets this user open, in the order
    // of orderSharedLectureCandidates - the user's OWN courses (enrolment /
    // staff) first, preview-only lectures elsewhere last, the uploading lecture
    // then oldest attachment within each tier. `detail()` runs the full
    // publication / course / section / drip checks and writes nothing, so this
    // returns only a lecture the user could open by id anyway. The SAME order
    // and the same checks are used by PlaybackService.issueTicket, so the
    // lecture shown (whose id the client then reports progress and completion
    // against) and the lecture the ticket is issued for agree.
    const ordered = await orderSharedLectureCandidates(
      video.lessonLinks.map((link) => ({ id: link.lessonId, courseId: link.lesson.courseId })),
      video.lessonId,
      async (courseId) => (await this.access.resolve({ userId, role, courseId })).canAccessContent,
    );
    let firstError: unknown = null;
    for (const { id: candidate } of ordered) {
      try {
        return await this.detail(candidate, userId, role, client);
      } catch (error) {
        firstError ??= error;
      }
    }
    throw firstError;
  }

  // ---------------------------------------------------------------------------
  // Completion
  // ---------------------------------------------------------------------------

  /**
   * Manual completion.
   *
   * Only honoured for lessons whose rule is MANUAL. For watch-based rules the
   * server decides from recorded progress — accepting a client's claim of
   * completion would make the rule decorative, which is exactly what spec §46
   * warns against.
   */
  async markComplete(lessonId: string, userId: string, role: UserRole) {
    const lesson = await this.prisma.lesson.findFirst({
      where: { id: lessonId, ...notDeleted },
      include: {
        course: {
          select: {
            id: true,
            status: true,
            completionRuleType: true,
            completionThreshold: true,
            completionRequireContiguous: true,
          },
        },
      },
    });
    if (!lesson) throw AppException.notFound('Lesson', lessonId);

    await this.access.assertContentAccess({
      userId,
      role,
      courseId: lesson.courseId,
      allowPreview: true,
      isPreviewContent: lesson.isPreview,
    });

    const rule = toCompletionRule(lesson, lesson.course);

    if (rule.type !== 'MANUAL') {
      const existing = await this.prisma.watchProgress.findUnique({
        where: { userId_lessonId: { userId, lessonId } },
      });

      const reached = this.meetsRule(rule, existing);
      if (!reached) {
        throw new AppException(ErrorCode.INVALID_STATE, {
          message:
            'This lesson completes automatically from watch progress; not enough has been watched yet',
          details: {
            rule,
            watchedPercent: existing
              ? rule.requireContiguous
                ? Math.round(
                    (existing.watchedSeconds / Math.max(1, existing.durationSeconds)) * 100,
                  )
                : existing.percent
              : 0,
          },
        });
      }
    }

    const now = new Date();

    const progress = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.watchProgress.upsert({
        where: { userId_lessonId: { userId, lessonId } },
        create: {
          userId,
          lessonId,
          courseId: lesson.courseId,
          positionSeconds: lesson.durationSeconds,
          durationSeconds: lesson.durationSeconds,
          percent: 100,
          watchedSeconds: lesson.durationSeconds,
          completed: true,
          completedAt: now,
        },
        update: { completed: true, completedAt: now, percent: 100, lastWatchedAt: now },
      });

      const completedCount = await tx.watchProgress.count({
        where: { userId, courseId: lesson.courseId, completed: true },
      });

      await tx.enrollment.updateMany({
        where: { userId, courseId: lesson.courseId },
        data: { completedLessons: completedCount, lastLessonId: lessonId, lastAccessedAt: now },
      });

      return updated;
    });

    return toWatchProgress(progress);
  }

  private meetsRule(
    rule: { type: string; threshold: number; requireContiguous: boolean },
    progress: { percent: number; watchedSeconds: number; durationSeconds: number } | null,
  ): boolean {
    if (!progress) return false;

    const effective = rule.requireContiguous
      ? Math.round((progress.watchedSeconds / Math.max(1, progress.durationSeconds)) * 100)
      : progress.percent;

    if (rule.type === 'WATCH_FULL') return effective >= 99;
    return effective >= rule.threshold;
  }

  // ---------------------------------------------------------------------------
  // Authoring
  // ---------------------------------------------------------------------------

  async create(
    sectionId: string,
    input: {
      title: string;
      titleAr?: string;
      description?: string;
      kind?: LessonKind;
      sortOrder?: number;
      isPreview?: boolean;
      durationSeconds?: number;
      status?: ContentStatus;
      completionRuleType?: 'WATCH_PERCENT' | 'WATCH_FULL' | 'MANUAL';
      completionThreshold?: number;
      completionRequireContiguous?: boolean;
    },
    actor: { id: string; role: UserRole },
  ) {
    const section = await this.prisma.courseSection.findFirst({
      where: { id: sectionId, ...notDeleted },
      select: { id: true, courseId: true },
    });
    if (!section) throw AppException.notFound('Section', sectionId);

    await this.access.assertCanManageCourse(actor.id, actor.role, section.courseId, 'content');

    const lesson = await this.prisma.$transaction(async (tx) => {
      // EVERY row in the section, soft-deleted included, because the
      // `@@unique([sectionId, sortOrder])` index covers every row too. A lesson
      // is soft-deleted by `remove()` with its `sortOrder` intact, so a deleted
      // row still occupies its position in the index even though no reader sees
      // it. Reading only live rows here computed a `target` that could land on
      // exactly that position, and the insert failed with P2002 - surfaced as
      // "A record with this sectionId already exists", because the handler
      // reports the FIRST field of the compound key.
      //
      // Add a lecture, delete it, add another: with live-only reads the second
      // add recomputed the same slot and was refused.
      const last = await tx.lesson.findFirst({
        where: { sectionId },
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });

      // The clamp to 1 is not redundant with the read above: `remove()` now
      // parks a deleted lecture at a NEGATIVE position, so in a section where
      // every lecture has been deleted `last` is negative and the next lecture
      // would otherwise be born below zero.
      const target = input.sortOrder ?? Math.max((last?.sortOrder ?? 0) + 1, 1);

      if (input.sortOrder !== undefined) {
        // An explicit position cannot be silently moved onto an occupied slot.
        // The shift below only relocates LIVE rows, so a deleted row holding
        // this position would still collide on insert.
        const occupied = await tx.lesson.findFirst({
          where: { sectionId, sortOrder: target },
          select: { id: true, deletedAt: true },
        });
        if (occupied) {
          throw AppException.conflict(
            'That position is already taken in this section. ' +
              'Leave the position empty to add the lecture at the end.',
            { sortOrder: target },
          );
        }

        // Shift live rows at/after the target up by one. The rows are made
        // negative first so the shift never transiently collides with itself
        // under the unique index, then flipped back below.
        await tx.$executeRaw`
          UPDATE lessons SET "sortOrder" = -("sortOrder" + 1)
          WHERE "sectionId" = ${sectionId} AND "sortOrder" >= ${target} AND "deletedAt" IS NULL
        `;
        // Restricted to live rows, which is exactly the set the statement above
        // made negative. Flipping an unfiltered set would also reposition
        // deleted rows that happened to hold a negative value, moving them into
        // a live lecture's slot. Narrowing the set cannot create a collision.
        await tx.$executeRaw`
          UPDATE lessons SET "sortOrder" = -"sortOrder"
          WHERE "sectionId" = ${sectionId} AND "sortOrder" < 0 AND "deletedAt" IS NULL
        `;
      }

      return tx.lesson.create({
        data: {
          courseId: section.courseId,
          sectionId,
          title: input.title.trim(),
          titleAr: input.titleAr?.trim(),
          description: input.description?.trim(),
          kind: input.kind ?? 'VIDEO',
          sortOrder: target,
          isPreview: input.isPreview ?? false,
          durationSeconds: input.durationSeconds ?? 0,
          status: input.status ?? ContentStatus.DRAFT,
          completionRuleType: input.completionRuleType,
          completionThreshold: input.completionThreshold,
          completionRequireContiguous: input.completionRequireContiguous,
        },
      });
    });

    await this.courses.recountCourse(section.courseId);

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.CREATE,
      entity: 'lesson',
      entityId: lesson.id,
      after: { courseId: section.courseId, title: lesson.title },
    });

    return lesson;
  }

  async update(
    lessonId: string,
    input: Record<string, unknown>,
    actor: { id: string; role: UserRole },
  ) {
    const lesson = await this.requireLesson(lessonId);
    await this.access.assertCanManageCourse(actor.id, actor.role, lesson.courseId, 'content');

    // A rename is stored trimmed. The DTO's MinLength(1) counts spaces, so
    // "   " used to pass validation and leave a lecture with a blank title.
    const title = typeof input.title === 'string' ? input.title.trim() : undefined;
    if (title !== undefined && title.length === 0) {
      throw AppException.validation({ title: ['title must not be empty'] });
    }

    const updated = await this.prisma.lesson.update({
      where: { id: lessonId },
      data: {
        title,
        titleAr: input.titleAr as string | undefined,
        description: input.description as string | undefined,
        kind: input.kind as LessonKind | undefined,
        isPreview: input.isPreview as boolean | undefined,
        status: input.status as ContentStatus | undefined,
        durationSeconds: input.durationSeconds as number | undefined,
        completionRuleType: input.completionRuleType as never,
        completionThreshold: input.completionThreshold as number | undefined,
        completionRequireContiguous: input.completionRequireContiguous as boolean | undefined,
      },
    });

    // Taking a lecture off the shelf (draft, hidden, archived) must stop
    // anyone already streaming it, not only the next person to ask.
    if (
      lesson.status === ContentStatus.PUBLISHED &&
      updated.status !== ContentStatus.PUBLISHED
    ) {
      await this.prisma.playbackTicket.updateMany({
        where: { lessonId, status: 'ACTIVE' },
        data: {
          status: 'REVOKED',
          revokedAt: new Date(),
          revokedReason: `Lecture ${updated.status.toLowerCase()}`,
        },
      });
    }

    await this.courses.recountCourse(lesson.courseId);

    // The lesson has just been PUBLISHED. If its lecture finished processing
    // while it was a draft, the "new video" notification was held back for
    // exactly this moment. Sends nothing unless one is owed; never throws.
    if (
      lesson.status !== ContentStatus.PUBLISHED &&
      updated.status === ContentStatus.PUBLISHED
    ) {
      await this.announcer?.settleForLesson(lessonId);
    }

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action:
        input.status && input.status !== lesson.status
          ? input.status === ContentStatus.ARCHIVED
            ? AuditAction.ARCHIVE
            : lesson.status === ContentStatus.ARCHIVED
              ? AuditAction.RESTORE
              : AuditAction.UPDATE
          : AuditAction.UPDATE,
      entity: 'lesson',
      entityId: lessonId,
      before: { title: lesson.title, status: lesson.status },
      after: { title: updated.title, status: updated.status },
    });

    return updated;
  }

  async reorder(sectionId: string, lessonIds: string[], actor: { id: string; role: UserRole }) {
    const section = await this.prisma.courseSection.findFirst({
      where: { id: sectionId, ...notDeleted },
      select: { courseId: true },
    });
    if (!section) throw AppException.notFound('Section', sectionId);

    await this.access.assertCanManageCourse(actor.id, actor.role, section.courseId, 'content');

    const existing = await this.prisma.lesson.findMany({
      where: { sectionId, ...notDeleted },
      select: { id: true },
    });
    const ids = new Set(existing.map((l) => l.id));

    if (lessonIds.length !== ids.size || !lessonIds.every((id) => ids.has(id))) {
      throw AppException.validation({
        lessonIds: ['must contain exactly the current lesson ids of this section'],
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE lessons SET "sortOrder" = -"sortOrder" - 1000
        WHERE "sectionId" = ${sectionId} AND "deletedAt" IS NULL
      `;
      for (const [index, id] of lessonIds.entries()) {
        await tx.lesson.update({ where: { id }, data: { sortOrder: index + 1 } });
      }
    });

    return { ok: true };
  }

  async remove(lessonId: string, actor: { id: string; role: UserRole }) {
    const lesson = await this.requireLesson(lessonId);
    await this.access.assertCanManageCourse(actor.id, actor.role, lesson.courseId, 'content');
    // Platform-wide switch, on top of the per-course assignment above.
    await this.access.assertTeacherCapability(actor.role, 'deleteLectures');

    const watched = await this.prisma.watchProgress.count({ where: { lessonId } });
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.lesson.update({
        where: { id: lessonId },
        data: { deletedAt: now, status: ContentStatus.ARCHIVED },
      });

      // The video row is retained: watch events reference it, and the object
      // storage cleanup is a separate, auditable job.
      //
      // Reused assets are NOT archived. This lesson may be holding a file that
      // other courses are still streaming, and archiving the shared row would
      // take their playback down as a side effect of deleting an unrelated
      // lecture. The lesson↔video links themselves cascade with the lesson.
      const owned = await tx.video.findMany({
        where: { lessonId },
        select: { id: true, lessonLinks: { select: { lessonId: true } } },
      });

      const orphaned = owned
        .filter((v) => v.lessonLinks.every((link) => link.lessonId === lessonId))
        .map((v) => v.id);

      if (orphaned.length > 0) {
        await tx.video.updateMany({
          where: { id: { in: orphaned } },
          data: { status: VideoStatus.ARCHIVED },
        });
      }

      await tx.playbackTicket.updateMany({
        where: { lessonId, status: 'ACTIVE' },
        data: { status: 'REVOKED', revokedAt: now, revokedReason: 'Lecture deleted' },
      });

      // Release this lecture's position, and every position still held by an
      // already-deleted lecture of this section.
      //
      // `@@unique([sectionId, sortOrder])` is NOT partial: the index
      // (`CREATE UNIQUE INDEX "lessons_sectionId_sortOrder_key"`) covers every
      // row, soft-deleted ones included. The `lesson.update` above leaves
      // `sortOrder` intact, so this row still occupies its slot when the next
      // statement runs.
      //
      // That statement used to be "shift every lecture below up by one", which
      // moved a live lecture onto the slot this row still holds - and onto the
      // slots held by lectures deleted earlier in this section. Two rows, one
      // position: 23505 -> P2002 -> the whole transaction rolled back, so the
      // delete never happened and the API answered 409 CONFLICT "A record with
      // this sectionId already exists" (the P2002 handler reports `target[0]`
      // of the compound key). It failed for every lecture that was not the
      // LAST one of its section - which is 8 of the 9 stranded ones.
      //
      // Vacating the slots instead is one statement over rows no reader can
      // see. `sortOrder -> -sortOrder - 1000` is injective, so two rows can
      // never meet, and every value it writes is negative while every live
      // lecture stays exactly where it is. Nothing here asks whether a video
      // exists: this path holds no storage client, no Gumlet client and no
      // queue, and a stranded upload is only an archived metadata row.
      //
      // The gaps left behind are harmless - readers only ORDER BY sortOrder,
      // `create()` allocates above the highest row, and `reorder()` recompacts
      // 1..N (which this also unblocks: a deleted row sitting on a live
      // position is what made THAT collide too).
      await tx.$executeRaw`
        UPDATE lessons SET "sortOrder" = -"sortOrder" - 1000
        WHERE "sectionId" = ${lesson.sectionId}
          AND "deletedAt" IS NOT NULL
          AND "sortOrder" >= 0
      `;
    });

    await this.courses.recountCourse(lesson.courseId);

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.DELETE,
      entity: 'lesson',
      entityId: lessonId,
      note: `Soft-deleted; ${watched} watch records preserved`,
    });

    return { ok: true, preservedWatchRecords: watched };
  }

  private async requireLesson(lessonId: string) {
    const lesson = await this.prisma.lesson.findFirst({
      where: { id: lessonId, ...notDeleted },
    });
    if (!lesson) throw AppException.notFound('Lesson', lessonId);
    return lesson;
  }
}
