import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AttachmentKind,
  AuditAction,
  ContentStatus,
  type CourseStatus,
  UserRole,
} from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import type { AuthenticatedUser } from '../../common/types/request-context';
import type { PlaybackConfig } from '../../config/configuration';
import { PrismaService, notDeleted } from '../../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CourseAccessService } from '../courses/course-access.service';
import { hasDocumentAccess, toAttachment } from '../courses/course.serializer';
import { DevicesService } from '../devices/devices.service';
import { DocumentOptimizationService } from '../document-optimization/document-optimization.service';
import { SecurityEventService } from '../security/security-event.service';
import {
  assertObjectKeyInNamespace,
  MAX_DOCUMENT_BYTES,
  StorageService,
} from '../storage/storage.service';

/** Matches the mobile app's `AttachmentTicket` type. */
export interface AttachmentTicketResponse {
  attachmentId: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
  watermark: {
    primary: string;
    secondary: string;
    sessionTag: string;
    opacity: number;
    moveIntervalSeconds: number;
  };
}

/**
 * Course materials.
 *
 * Protected attachments follow the same model as video (spec §46/§47): no
 * permanent URL, a short-lived viewer-bound signed link, device binding
 * enforced, and a watermark payload so a leaked PDF screenshot is traceable.
 *
 * The one difference from video: there is no streaming session, so no
 * concurrency slot and no heartbeat. The link simply expires.
 */
@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);
  private readonly cfg: PlaybackConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CourseAccessService,
    private readonly devices: DevicesService,
    private readonly storage: StorageService,
    private readonly security: SecurityEventService,
    private readonly audit: AuditService,
    config: ConfigService,
    private readonly documentOptimization: DocumentOptimizationService,
  ) {
    this.cfg = config.getOrThrow<PlaybackConfig>('playback');
  }

  // ---------------------------------------------------------------------------
  // Student access
  // ---------------------------------------------------------------------------

  async issueTicket(params: {
    user: AuthenticatedUser;
    attachmentId: string;
    integritySuspect: boolean;
    ip?: string | null;
  }): Promise<AttachmentTicketResponse> {
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: params.attachmentId, ...notDeleted },
      include: { course: { select: { id: true, status: true } } },
    });

    if (!attachment) throw AppException.notFound('Attachment', params.attachmentId);

    await this.access.assertContentAccess({
      userId: params.user.id,
      role: params.user.role,
      courseId: attachment.courseId,
      allowPreview: true,
      isPreviewContent: attachment.isPreview,
    });

    // Publication, for students, independent of entitlement.
    //
    // The lesson endpoint refuses a student a lecture whose lesson or section is
    // not PUBLISHED - hiding a section must not merely drop it from the outline
    // while leaving its lectures openable by id. A document ticket has to hold
    // the same line, otherwise the attachment id alone is enough to read a draft
    // lecture's material. Entitlement checks cannot catch this: an ENROLLED
    // student passes every one of them for a course whose lesson is still a
    // draft.
    if (params.user.role === UserRole.STUDENT) {
      let lessonStatus: ContentStatus | null = null;
      let sectionStatus: ContentStatus | null = null;

      if (attachment.lessonId) {
        const lesson = await this.prisma.lesson.findUnique({
          where: { id: attachment.lessonId },
          select: { status: true, section: { select: { status: true } } },
        });
        lessonStatus = lesson?.status ?? null;
        sectionStatus = lesson?.section?.status ?? null;
      }

      if (attachment.sectionId) {
        const section = await this.prisma.courseSection.findUnique({
          where: { id: attachment.sectionId },
          select: { status: true },
        });
        sectionStatus = section?.status ?? null;
      }

      const unpublished =
        (lessonStatus !== null && lessonStatus !== ContentStatus.PUBLISHED) ||
        (sectionStatus !== null && sectionStatus !== ContentStatus.PUBLISHED);

      if (unpublished) {
        // NotFound, not Forbidden: a draft lecture's document must be
        // indistinguishable from one that never existed.
        throw AppException.notFound('Attachment', params.attachmentId);
      }
    }

    // Section scope, for both the shapes an attachment can have.
    //
    // A document hanging off a LESSON inherits that lesson's section. One
    // scoped to a SECTION carries it directly. Either way a student who
    // bought only part 1 must not be able to pull part 2's handout, and when
    // section-scoped attachments were added this check had to learn the
    // second shape — reading `lessonId` alone would have skipped it entirely
    // and handed the file over. Course-level material (both null) is
    // deliberately unaffected: it is not part of any section.
    if (params.user.role === UserRole.STUDENT && !attachment.isPreview) {
      let sectionId: string | null = attachment.sectionId;

      if (!sectionId && attachment.lessonId) {
        const lesson = await this.prisma.lesson.findUnique({
          where: { id: attachment.lessonId },
          select: { sectionId: true },
        });
        sectionId = lesson?.sectionId ?? null;
      }

      if (sectionId) {
        await this.access.assertSectionAccessible({
          userId: params.user.id,
          courseId: attachment.courseId,
          sectionId,
        });
      }
    }

    // Protected material is device-bound exactly like video. Un-protected
    // handouts (a syllabus) are not, because they are meant to be shareable.
    if (attachment.isProtected) {
      await this.devices.assertAuthorizedForProtectedContent({
        userId: params.user.id,
        role: params.user.role,
        deviceKey: params.user.deviceKey,
        sessionDeviceId: params.user.deviceId,
        integritySuspect: params.integritySuspect,
        ip: params.ip,
      });
    }

    const ttl = this.cfg.ticketTtl;
    const expiresAt = new Date(Date.now() + ttl * 1000);

    const url = await this.storage.signMediaUrl({
      objectKey: attachment.objectKey,
      expiresInSeconds: ttl,
      userId: params.user.id,
      sessionId: params.user.sessionId,
      deviceId: params.user.deviceId,
      ticketId: `att_${attachment.id}`,
    });

    const profile = await this.prisma.user.findUniqueOrThrow({
      where: { id: params.user.id },
      select: { fullName: true },
    });

    if (attachment.lessonId) {
      await this.prisma.watchEvent
        .create({
          data: {
            userId: params.user.id,
            lessonId: attachment.lessonId,
            courseId: attachment.courseId,
            type: 'STARTED',
            positionSeconds: 0,
          },
        })
        .catch(() => undefined);
    }

    return {
      attachmentId: attachment.id,
      url,
      headers: {},
      expiresAt: expiresAt.toISOString(),
      watermark: {
        primary: profile.fullName,
        secondary: `ID: ${params.user.id.slice(-8).toUpperCase()}`,
        sessionTag: createHash('sha256')
          .update(`${params.user.id}:${attachment.id}:${randomBytes(8).toString('hex')}`)
          .digest('base64url')
          .slice(0, 16)
          .toUpperCase(),
        opacity: 0.25,
        moveIntervalSeconds: 30,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Authoring
  // ---------------------------------------------------------------------------

  async create(
    input: {
      courseId: string;
      lessonId?: string;
      sectionId?: string;
      title: string;
      kind: AttachmentKind;
      objectKey: string;
      mimeType?: string;
      sizeBytes?: number;
      pageCount?: number;
      isProtected?: boolean;
      isDownloadable?: boolean;
      isPreview?: boolean;
      sortOrder?: number;
    },
    actor: { id: string; role: UserRole },
  ) {
    await this.access.assertCanManageCourse(actor.id, actor.role, input.courseId, 'content');

    // One scope, or none. Two would mean two different access rules for one
    // file, and there is a CHECK constraint behind this that would reject the
    // row anyway — this is the error an Admin can act on.
    if (input.lessonId && input.sectionId) {
      throw AppException.validation({
        sectionId: ['a document belongs to a lecture or to a section, not both'],
      });
    }

    if (input.lessonId) {
      const lesson = await this.prisma.lesson.findFirst({
        where: { id: input.lessonId, courseId: input.courseId, ...notDeleted },
        select: { id: true },
      });
      if (!lesson) {
        throw AppException.validation({
          lessonId: ['lesson does not belong to this course'],
        });
      }
    }

    // Checked against the course for the same reason as the lesson: without
    // it an Admin on course A could attach a file scoped to a section of
    // course B, and every later access check would consult the wrong course.
    if (input.sectionId) {
      const section = await this.prisma.courseSection.findFirst({
        where: { id: input.sectionId, courseId: input.courseId, ...notDeleted },
        select: { id: true },
      });
      if (!section) {
        throw AppException.validation({
          sectionId: ['section does not belong to this course'],
        });
      }
    }

    const isProtected = input.isProtected ?? true;

    // Held to this course's own attachment prefix.
    //
    // Two reasons, and the second is the one that bites. The download path
    // resolves an attachment against the uploads bucket, and the delete path
    // infers the bucket from the key itself — `attachments/` means uploads,
    // anything else means the media bucket. An off-namespace key therefore turns
    // "delete this course material" into "delete that object", which reaches
    // HLS renditions and other courses' images.
    assertObjectKeyInNamespace(
      input.objectKey,
      StorageService.attachmentPrefix(input.courseId),
      'objectKey',
    );

    // The object's real size, read back from storage.
    //
    // The upload itself ran through a presigned PUT, whose signature binds only
    // `host` — and R2 ignores `x-amz-content-length-range`, so nothing stopped
    // the bytes that actually landed from being larger than the `sizeBytes` this
    // request declared. That declared value is the client's own claim and is
    // capped at `@Min(0)`, so persisting it would let an oversized object be
    // recorded as a small one. The `media` bucket is the WRITE site, which is
    // what the delete path and `bucketForKey` both expect.
    const sizeBytes = await this.storage.assertUploadWithinLimit({
      bucket: 'media',
      objectKey: input.objectKey,
      maxBytes: MAX_DOCUMENT_BYTES,
      field: 'sizeBytes',
    });

    const attachment = await this.prisma.attachment.create({
      data: {
        courseId: input.courseId,
        lessonId: input.lessonId,
        sectionId: input.sectionId,
        title: input.title.trim(),
        kind: input.kind,
        objectKey: input.objectKey,
        mimeType: input.mimeType,
        sizeBytes: BigInt(sizeBytes),
        pageCount: input.pageCount,
        isProtected,
        // A protected file is never downloadable — the two flags contradict
        // each other and protection wins.
        isDownloadable: isProtected ? false : (input.isDownloadable ?? true),
        isPreview: input.isPreview ?? false,
        sortOrder: input.sortOrder ?? 0,
        uploadedById: actor.id,
      },
    });

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.CREATE,
      entity: 'attachment',
      entityId: attachment.id,
      after: {
        courseId: input.courseId,
        lessonId: input.lessonId ?? null,
        sectionId: input.sectionId ?? null,
        title: attachment.title,
        isProtected,
      },
    });

    // Heavy scanned PDFs are re-encoded in the background (when enabled). Not
    // awaited and never throws: the upload is complete and served as is.
    void this.documentOptimization.requestForAttachment(attachment);

    return toAttachment(attachment, true);
  }

  async update(
    attachmentId: string,
    input: {
      title?: string;
      isProtected?: boolean;
      isDownloadable?: boolean;
      isPreview?: boolean;
      sortOrder?: number;
    },
    actor: { id: string; role: UserRole },
  ) {
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, ...notDeleted },
    });
    if (!attachment) throw AppException.notFound('Attachment', attachmentId);

    await this.access.assertCanManageCourse(
      actor.id,
      actor.role,
      attachment.courseId,
      'content',
    );

    const isProtected = input.isProtected ?? attachment.isProtected;

    const updated = await this.prisma.attachment.update({
      where: { id: attachmentId },
      data: {
        title: input.title?.trim(),
        isProtected,
        isDownloadable: isProtected ? false : input.isDownloadable,
        isPreview: input.isPreview,
        sortOrder: input.sortOrder,
      },
    });

    // Create and delete were audited; an edit that turns a protected file into
    // a free sample (or back) was not, though it changes who can read it.
    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.UPDATE,
      entity: 'attachment',
      entityId: attachmentId,
      before: {
        title: attachment.title,
        isPreview: attachment.isPreview,
        isProtected: attachment.isProtected,
      },
      after: {
        title: updated.title,
        isPreview: updated.isPreview,
        isProtected: updated.isProtected,
      },
    });

    return toAttachment(updated, true);
  }

  async remove(attachmentId: string, actor: { id: string; role: UserRole }) {
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, ...notDeleted },
    });
    if (!attachment) throw AppException.notFound('Attachment', attachmentId);

    await this.access.assertCanManageCourse(
      actor.id,
      actor.role,
      attachment.courseId,
      'content',
    );

    const deleted = await this.prisma.attachment.update({
      where: { id: attachmentId },
      data: { deletedAt: new Date() },
    });
    // The key the row held AT deletion, not the one read above: background PDF
    // optimization may have switched it in between, and deleting the earlier
    // key would remove the retained original and orphan the served copy.
    const objectKey = deleted?.objectKey ?? attachment.objectKey;

    // Course materials are always issued into the uploads bucket, and create now
    // refuses an off-namespace key, so the bucket is a fact rather than a guess.
    // Guessing it from the key is what previously let "delete this material"
    // reach into the media bucket and remove an HLS rendition instead.
    await this.storage
      .deleteObject('uploads', objectKey)
      .catch(() => undefined);
    // Materials uploaded since the bucket fix (see attachment-storage-bucket
    // spec) live in MEDIA, which is where every reader looks; deleting only
    // from uploads left their bytes behind forever. Scoped to the attachments
    // namespace, so this can never reach an HLS rendition or a thumbnail.
    if (objectKey.startsWith('attachments/')) {
      await this.storage
        .deleteObject('media', objectKey)
        .catch(() => undefined);
    }

    await this.audit.record({
      actorId: actor.id,
      actorRole: actor.role,
      action: AuditAction.DELETE,
      entity: 'attachment',
      entityId: attachmentId,
    });

    return { ok: true };
  }

  /**
   * The documents belonging to a section as a whole.
   *
   * Deliberately NOT a union with its lectures' documents: the dashboard and
   * the app both need to show "this section has 2 files" separately from "this
   * lecture has 1", and merging them here would make that impossible to
   * express without a second query anyway.
   */
  async listForSection(sectionId: string, userId: string, role: UserRole) {
    const section = await this.prisma.courseSection.findFirst({
      where: { id: sectionId, ...notDeleted },
      select: {
        id: true,
        courseId: true,
        status: true,
        course: { select: { id: true, status: true } },
      },
    });
    if (!section) throw AppException.notFound('Section', sectionId);
    await this.assertCoursePageVisible(section.course, userId, role);
    // An unpublished section is not in the student's outline, and its
    // documents are refused by `issueTicket`; its handout titles are not listed
    // either (the course-level lists apply the same rule through
    // STUDENT_VISIBLE_ATTACHMENTS). Answered as if it did not exist.
    if (role === UserRole.STUDENT && section.status !== ContentStatus.PUBLISHED) {
      throw AppException.notFound('Section', sectionId);
    }

    const decision = await this.access.resolve({
      userId,
      role,
      courseId: section.courseId,
    });

    const rows = await this.prisma.attachment.findMany({
      where: { sectionId, ...notDeleted },
      orderBy: { sortOrder: 'asc' },
    });

    // `canAccessContent` decides whether the row carries anything actionable;
    // the list itself is visible either way, so a student can see that buying
    // the section would give them three handouts. Narrowed to this section for
    // a section-scoped enrolment, exactly as `issueTicket` narrows it.
    const open = hasDocumentAccess(
      decision.canAccessContent,
      await this.studentSectionScope(userId, role, section.courseId),
      section.id,
    );
    const previewUnlocks = this.access.previewUnlocks(decision);
    return rows.map((a) => toAttachment(a, open, previewUnlocks));
  }

  async listForLesson(lessonId: string, userId: string, role: UserRole) {
    const lesson = await this.prisma.lesson.findFirst({
      where: { id: lessonId, ...notDeleted },
      select: {
        id: true,
        courseId: true,
        sectionId: true,
        isPreview: true,
        status: true,
        section: { select: { status: true } },
        course: { select: { id: true, status: true } },
      },
    });
    if (!lesson) throw AppException.notFound('Lesson', lessonId);
    await this.assertCoursePageVisible(lesson.course, userId, role);
    // As for a section: an unpublished lecture, or one inside an unpublished
    // section, lists nothing to a student.
    if (
      role === UserRole.STUDENT &&
      (lesson.status !== ContentStatus.PUBLISHED ||
        lesson.section.status !== ContentStatus.PUBLISHED)
    ) {
      throw AppException.notFound('Lesson', lessonId);
    }

    const decision = await this.access.resolve({ userId, role, courseId: lesson.courseId });

    const rows = await this.prisma.attachment.findMany({
      where: { lessonId, ...notDeleted },
      orderBy: { sortOrder: 'asc' },
    });

    const open = hasDocumentAccess(
      decision.canAccessContent,
      await this.studentSectionScope(userId, role, lesson.courseId),
      lesson.sectionId,
    );
    const previewUnlocks = this.access.previewUnlocks(decision);
    return rows.map((a) => toAttachment(a, open, previewUnlocks));
  }

  /** A student's section scope (null = whole course); staff are never scoped. */
  private async studentSectionScope(
    userId: string,
    role: UserRole,
    courseId: string,
  ): Promise<string[] | null> {
    return role === UserRole.STUDENT ? this.access.allowedSectionIds(userId, courseId) : null;
  }

  /**
   * The document lists of a section or a lecture are part of the course page,
   * so they follow its visibility rule (`CourseAccessService.mayViewCoursePage`)
   * - they used to answer for any course status, listing the document titles
   * of a DRAFT or HIDDEN course to anyone holding a section or lecture id.
   */
  private async assertCoursePageVisible(
    course: { id: string; status: CourseStatus },
    userId: string,
    role: UserRole,
  ): Promise<void> {
    const isStaff = role !== UserRole.STUDENT;
    if (!(await this.access.mayViewCoursePage({ userId, isStaff, course }))) {
      throw new AppException(ErrorCode.COURSE_NOT_AVAILABLE);
    }
  }
}
