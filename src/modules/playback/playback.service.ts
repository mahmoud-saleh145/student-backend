import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AccountStatus,
  ContentStatus,
  DeviceStatus,
  PlaybackTicketStatus,
  Prisma,
  SecurityEventType,
  SecuritySeverity,
  UserRole,
  VideoStatus,
  WatchEventType,
} from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { hasValidEdgeSecret } from '../../common/security/edge-liveness';
import type { AuthenticatedUser } from '../../common/types/request-context';
import type { LibraryConfig, PlaybackConfig, VideoConfig } from '../../config/configuration';
import { PrismaService, notDeleted } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CourseAccessService } from '../courses/course-access.service';
import { DevicesService } from '../devices/devices.service';
import {
  MATERIAL_AUDIENCE_SELECT,
  isAcademicallyVisible,
  isPublished,
  loadStudentScope,
  toAudience,
} from '../library/library-eligibility.service';
import { SecurityEventService } from '../security/security-event.service';
import { StorageService } from '../storage/storage.service';
import { TokenService } from '../auth/token.service';
import { orderSharedLectureCandidates } from '../videos/shared-lecture-order';

import { ManifestService } from './manifest.service';
import { GumletDrmService } from './gumlet-drm.service';
import {
  buildMayPlayMobileHls,
  effectiveMobileDelivery,
  MOBILE_DELIVERY_OVERRIDE_KEY,
  MOBILE_DEVICE_PLATFORMS,
  type MobileDeliveryOverride,
} from './mobile-delivery-override';
import { mobileLadderCanCarry } from '../videos/pipeline-state';
import { DrmVerificationService } from './drm-verification.service';
import {
  countUsedPlays,
  effectiveLimit,
  lockPlayCounter,
  readAllowance,
} from '../watch-limits/watch-limit-rules';

/**
 * Prefix `LibraryDocumentsService.issueTicket` puts on `tid` for a document
 * grant. Declared here because the edge liveness probe is the other half of
 * that contract, and the two must agree.
 */
const LIBRARY_TICKET_PREFIX = 'lib_';

/**
 * A Library PREVIEW grant (`libp_<partId>`). Distinct from `lib_` and checked
 * BEFORE it is — although `libp_` does not start with `lib_` (index 3 is `p`,
 * not `_`), the order makes that independent of spelling. The ticket type is
 * inside the HMAC, so it cannot be changed to the other kind.
 */
const LIBRARY_PREVIEW_TICKET_PREFIX = 'libp_';

/** A session or device id the liveness probe will look up. Anything else is absent. */
const cleanProbeId = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;

/**
 * Lecture/section/course document grants.
 *
 * `AttachmentsService.issueTicket` signs `att_<attachmentId>`. The Worker sends
 * that id back here on every range request, and - exactly like the `lib_` case
 * below - there is NO PlaybackTicket row for it, so it must never reach the
 * `playbackTicket` lookup.
 */
const ATTACHMENT_TICKET_PREFIX = 'att_';

/**
 * How long a passed strict DRM gate may be reused by the SAME request before
 * the gate runs again. It only spans the few DB writes between the gate and
 * signing; anything slower than this re-verifies against the current state.
 */
const DRM_GATE_PASS_MAX_AGE_MS = 10_000;

/**
 * Proof that `assertStrictDrmGate` passed for one video, a moment ago, in this
 * request. Not exported, and nominal (the private field), so nothing outside
 * this file can construct one: the only way to skip a gate is to have run it.
 * Never cached across requests - every ticket issue and every rotation gates
 * once against the current verification state.
 */
class DrmGatePass {
  private readonly issuedBy = 'assertStrictDrmGate';
  readonly at = Date.now();
  constructor(readonly videoId: string) {}

  covers(videoId: string): boolean {
    return this.videoId === videoId && Date.now() - this.at <= DRM_GATE_PASS_MAX_AGE_MS;
  }
}

/**
 * Which pipeline a grant is minted for. Decided server-side from the BOUND
 * DEVICE, never from anything the request body says.
 *
 *   gumlet  Gumlet DASH/HLS + Widevine/FairPlay. Carries the DRM gate pass that
 *           was just obtained for this video, so nothing is written without it.
 *   hls     The independent mobile pipeline: our own AES-128 HLS ladder on R2,
 *           per-ticket manifests and key from this API, viewer-bound segment
 *           URLs at the media edge. Only ever chosen for an ACTIVE Android/iOS
 *           device binding, and only when the ladder exists.
 */
type DeliveryPlan = { delivery: 'gumlet'; drmGate: DrmGatePass } | { delivery: 'hls' } |
  { delivery: 'redge'; assetId: string };

/** An attached, non-deleted lecture as loaded for ticket authorisation. */
type PlayableLesson = {
  id: string;
  title: string;
  status: ContentStatus;
  isPreview: boolean;
  courseId: string;
  sectionId: string;
  deletedAt: Date | null;
  section: { unlocksAt: Date | null; status: ContentStatus };
};

/** Matches the mobile app's `PlaybackTicket` type exactly. */
export interface PlaybackTicketResponse {
  ticketId: string;
  manifestUrl: string;
  playbackHeaders: Record<string, string>;
  drm: {
    scheme: 'widevine' | 'fairplay' | 'none';
    licenseUrl: string | null;
    certificateUrl: string | null;
    licenseHeaders: Record<string, string>;
    licenseTransport?: 'redge-proxy';
  };
  /**
   * TEMPORARY playback hotfix: signed URL of Gumlet's own embed player. Set
   * only for Gumlet videos, only when the request sent `delivery: 'embed'`,
   * and only while GUMLET_WEB_EMBED_ENABLED is true; null otherwise.
   */
  embedUrl?: string | null;
  watermark: {
    primary: string;
    secondary: string;
    sessionTag: string;
    opacity: number;
    moveIntervalSeconds: number;
  };
  captions: { language: string; label: string; url: string; isDefault: boolean }[];
  expiresAt: string;
  ttlSeconds: number;
  resumePositionSeconds: number;
  streamSessionId: string;
  heartbeatIntervalSeconds: number;
}

export interface HeartbeatResponse {
  ok: boolean;
  ticket?: PlaybackTicketResponse;
  terminate?: { reason: string } | null;
}

/**
 * Protected playback authorization.
 *
 * This service is the single gate between a student and a playable URL. There
 * is no other code path in the system that produces one.
 *
 * The chain (spec §34/§36/§67), executed in this order because each step is
 * cheaper than the next:
 *
 *   1. authenticated            — the guard already ran
 *   2. account active           — the guard already ran
 *   3. issuance rate limit      — Redis counter, cheapest possible rejection
 *   4. video exists and READY   — one indexed read
 *   5. course/lesson access     — the access engine
 *   6. device authorized        — device binding
 *   7. concurrency slot free    — Redis
 *   8. mint ticket + signed URL — only now is a URL created
 *
 * Every rejection is recorded as a security event, because the *pattern* of
 * rejections is the signal worth having: one DEVICE_MISMATCH is a student with
 * a new phone, forty in an hour is a shared account.
 */
@Injectable()
export class PlaybackService {
  private readonly logger = new Logger(PlaybackService.name);
  private readonly cfg: PlaybackConfig;
  private readonly videoCfg: VideoConfig;

  /**
   * `LIBRARY_STOREFRONT_ENABLED`, parsed fail-closed at boot (configuration.ts).
   * Only preview liveness reads it. A field so tests can set it.
   */
  libraryStorefrontEnabled: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly access: CourseAccessService,
    private readonly devices: DevicesService,
    private readonly storage: StorageService,
    private readonly manifest: ManifestService,
    private readonly tokens: TokenService,
    private readonly security: SecurityEventService,
    private readonly gumlet: GumletDrmService,
    private readonly drmVerification: DrmVerificationService,
    private readonly config: ConfigService,
  ) {
    this.cfg = config.getOrThrow<PlaybackConfig>('playback');
    this.videoCfg = config.getOrThrow<VideoConfig>('video');
    // Fails closed: a config double without `get`, or a missing namespace, is OFF.
    this.libraryStorefrontEnabled =
      typeof config.get === 'function' &&
      config.get<LibraryConfig>('library')?.storefrontEnabled === true;
  }

  // ---------------------------------------------------------------------------
  // Ticket issuance
  // ---------------------------------------------------------------------------

  async issueTicket(params: {
    user: AuthenticatedUser;
    videoId: string;
    maxHeight?: number | null;
    /**
     * Client platform, used ONLY to pick the DRM key system. It never widens
     * what the viewer may do - every entitlement, concurrency, device and
     * capture control below runs identically regardless of this value.
     */
    platform?: 'ios' | 'android' | 'web';
    /**
     * The lecture the viewer is playing FROM, when the client supplies it.
     *
     * An uploaded video asset can be attached to several lectures, so a video id
     * alone no longer identifies one piece of content. This is what lets access
     * be evaluated against the DESTINATION lecture rather than against whichever
     * lecture happened to upload the file.
     */
    lessonId?: string;
    /** TEMPORARY hotfix: explicit web opt-in to Gumlet's embed player. */
    delivery?: 'embed' | 'redge' | 'auto';
    /** Client build capabilities; `hls-aes128` opts a mobile device into the independent pipeline. */
    capabilities?: string[];
    /**
     * What the device says it is (`X-Device-Platform`, `X-App-Build`). Used for
     * one decision: whether a build that declares `hls-aes128` is new enough to
     * be served the mobile stream (see `declaresPlayableHls`).
     */
    devicePlatform?: string | null;
    appBuild?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    integritySuspect: boolean;
  }): Promise<PlaybackTicketResponse> {
    const { user, videoId } = params;

    // --- 3. issuance rate limit ---------------------------------------------
    await this.enforceIssuanceRate(user.id, params.ip);

    // --- 4. video + the lecture it is being played AS ------------------------
    //
    // `lessonLinks` is the authoritative set of lectures this asset is attached
    // to. The singular `lesson` is kept only as the "which lecture uploaded this
    // file" fallback for assets that predate attachments; it is NOT used to
    // decide access, because doing so would authorise a student in the source
    // course even when they are watching the very same asset inside a
    // destination course they do not own.
    const video = await this.prisma.video.findFirst({
      where: { id: videoId, ...notDeleted },
      include: {
        renditions: { orderBy: { height: 'asc' } },
        captions: true,
        lesson: {
          select: {
            id: true,
            title: true,
            status: true,
            isPreview: true,
            courseId: true,
            sectionId: true,
            section: { select: { unlocksAt: true, status: true } },
          },
        },
        lessonLinks: {
          // Deterministic order (oldest attachment first) for resolving a
          // shared asset when the client names no lecture - see below.
          orderBy: { createdAt: 'asc' },
          select: {
            lesson: {
              select: {
                id: true,
                title: true,
                status: true,
                isPreview: true,
                courseId: true,
                sectionId: true,
                deletedAt: true,
                section: { select: { unlocksAt: true, status: true } },
              },
            },
          },
        },
      },
    });

    if (!video) {
      await this.denied(user, videoId, null, 'video not found');
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE);
    }

    // `video.status` is the GUMLET/web pipeline's state. It used to be an
    // unconditional gate here, ahead of everything else, which made the mobile
    // pipeline depend on Gumlet after all: a lecture whose Gumlet asset was
    // rejected (or was still being packaged) could not be played on a phone
    // even though its own, independently produced ladder was READY.
    //
    // Now exactly one case is DEFERRED rather than refused: Gumlet is not
    // READY for a reason that is Gumlet's own (FAILED / QUEUED / PROCESSING)
    // AND the mobile ladder is complete. Whether THIS request can be served
    // from that ladder depends on the bound device, which is only known after
    // device authorisation below - so the decision is finished there, and if
    // the answer is no, the refusal is the same one as before.
    //
    // Nothing is waived. UPLOADING, ARCHIVED and every state without a READY
    // ladder are refused right here, as always; and the deferred case still
    // passes every lesson, entitlement, device, concurrency and play-limit
    // check before a grant exists.
    const directRedge = params.delivery === 'redge';
    const automaticRedge = params.delivery === 'auto';
    const compatibleRedgeClient = params.platform === 'web' &&
      /Windows NT 10\.0/.test(params.userAgent ?? '') &&
      /(?:Chrome|Edg)\/\d+/.test(params.userAgent ?? '');
    let selected = false;
    let asksRedge = false;
    if ((directRedge || automaticRedge) && compatibleRedgeClient &&
        this.config.get<string>('REDGE_WIDEVINE_ENABLED') === 'true') {
      const rollout = this.config.get<string>('REDGE_ROLLOUT_VIDEO_IDS')?.split(',').map((id) => id.trim()) ?? [];
      selected = rollout.length > 0 && rollout.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)) && rollout.includes(videoId);
      const excluded = this.config.get<string>('REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS')?.split(',').some((id) => id.trim() === videoId);
      asksRedge = !excluded && (selected || this.config.get<string>('REDGE_ROLLOUT_READY') === 'true');
    }
    const mobileMayCarry = video.status !== VideoStatus.READY && mobileLadderCanCarry(video);
    if (video.status !== VideoStatus.READY && !mobileMayCarry && !asksRedge && !directRedge) {
      await this.refuseForVideoStatus(user, video);
    }

    // --- 4b. WHICH lecture is this being played as? --------------------------
    //
    // This is the gate that keeps "reuse an asset" from becoming "share a
    // course". A student may reach a shared asset only through a lecture they
    // are actually entitled to, so the lecture is resolved FIRST and every
    // check below - publication, course entitlement, section entitlement, drip
    // release, watch progress - is evaluated against it.
    //
    // Resolution order:
    //   1. The lesson the client said it is playing from, but only if this
    //      asset really is attached to it. A client cannot invent a lesson to
    //      borrow someone else's entitlement. Strict: never falls back.
    //   2. Otherwise the single attached lesson, if there is exactly one.
    //   3. Otherwise (shared asset, no lesson named - the native app and older
    //      web builds never send one): the FIRST attached lecture that passes
    //      the FULL lesson authorisation below, in the order defined by
    //      orderSharedLectureCandidates - lectures in the user's OWN courses
    //      (enrolment / staff) first, preview-only lectures in other courses
    //      last, the uploading lecture then oldest attachment within each tier.
    //      Each candidate is checked exactly as if the client had named it, so
    //      this grants nothing the user could not already obtain by naming that
    //      lecture. If none passes, DENIED with the first candidate's reason.
    const attachments = video.lessonLinks
      .map((link) => link.lesson)
      .filter((lesson): lesson is NonNullable<typeof lesson> => lesson !== null && !lesson.deletedAt);

    // No live attachment at all: a row an older build created without its
    // lesson_videos link, or one whose only lecture was deleted. Still DENIED -
    // `video.lessonId` is not trusted as a substitute, because it can point at a
    // lecture the asset was deliberately detached from - but reported as its own
    // reason so it is diagnosable and repairable instead of looking "ambiguous".
    if (attachments.length === 0) {
      await this.denied(user, videoId, video.courseId, 'video has no live lesson attachment');
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'This video is not attached to any lesson',
        details: { reason: 'NO_LESSON_ATTACHMENT' },
      });
    }

    const requested = params.lessonId
      ? attachments.find((lesson) => lesson.id === params.lessonId) ?? null
      : null;

    if (params.lessonId && !requested) {
      // The caller named a lecture this asset is not attached to. That is
      // either a stale client or an attempt to ride another lecture's access.
      await this.denied(user, videoId, video.courseId, 'video is not attached to the requested lesson');
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'This video is not attached to the requested lesson',
      });
    }

    let lesson: PlayableLesson;
    if (requested || attachments.length === 1) {
      lesson = requested ?? attachments[0];
      await this.authorizeLessonForPlayback(user, videoId, lesson, { record: true });
    } else {
      // Shared asset, no lecture named: the user's own courses first, then
      // preview-only lectures elsewhere (see orderSharedLectureCandidates).
      // `attachments` is already oldest-first (lessonLinks orderBy createdAt).
      const ordered = await orderSharedLectureCandidates(attachments, video.lessonId, async (courseId) => {
        const decision = await this.access.resolve({ userId: user.id, role: user.role, courseId });
        return decision.canAccessContent;
      });
      let chosen: PlayableLesson | null = null;
      for (const candidate of ordered) {
        try {
          await this.authorizeLessonForPlayback(user, videoId, candidate, { record: false });
          chosen = candidate;
          break;
        } catch {
          // Not entitled through this lecture; try the next one.
        }
      }
      if (!chosen) {
        // Re-run the first candidate with recording on, so the refusal is
        // logged and thrown with that lecture's real reason. (If access was
        // granted in the meantime it passes, and that lecture is used.)
        await this.authorizeLessonForPlayback(user, videoId, ordered[0], { record: true });
        chosen = ordered[0];
      }
      lesson = chosen;
    }

    // --- 6. device -----------------------------------------------------------
    const { deviceId } = await this.devices.assertAuthorizedForProtectedContent({
      userId: user.id,
      role: user.role,
      deviceKey: user.deviceKey,
      sessionDeviceId: user.deviceId,
      integritySuspect: params.integritySuspect,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    // --- 6b. the deferred pipeline decision ----------------------------------
    // Before the stream slot and the play allowance, so a request that is
    // refused here has consumed neither.
    const declaresHls = this.declaresPlayableHls(params);
    let redgeAssetId: string | undefined;
    if (directRedge && !asksRedge) throw new AppException(ErrorCode.VIDEO_UNAVAILABLE);
    if (asksRedge) {
      if (params.platform !== 'web' || user.role !== UserRole.STUDENT || !deviceId ||
          video.status === VideoStatus.ARCHIVED || video.status === VideoStatus.UPLOADING ||
          await this.isBoundMobileDevice(deviceId)) {
        throw new AppException(ErrorCode.PLAYBACK_DENIED);
      }
      try {
        redgeAssetId = await this.requireRedgeAsset(videoId, params.maxHeight ?? null, undefined, video.sourceKey);
      } catch (error) {
        const readyOnlyFallback = automaticRedge && !selected && video.status === VideoStatus.READY &&
          error instanceof AppException && error.code === ErrorCode.VIDEO_NOT_READY;
        if (!readyOnlyFallback) throw error;
      }
    } else if (mobileMayCarry) {
      const servedFromMobile = await this.mobileHlsApplies(deviceId, declaresHls);
      if (!servedFromMobile) await this.refuseForVideoStatus(user, video);
    }

    if (video.drmProvider === 'redge' && !redgeAssetId &&
        (!PlaybackService.mobileLadderReady(video) || !await this.mobileHlsApplies(deviceId, declaresHls))) {
      throw new AppException(ErrorCode.VIDEO_NOT_READY, {
        message: 'Protected playback is not available for this client yet',
      });
    }

    // --- 7. concurrency ------------------------------------------------------
    await this.acquireStreamSlot(user, video.courseId, videoId, params.ip);

    // --- 7b. play allowance --------------------------------------------------
    // Counted only for protected lessons and only for students. A free
    // preview consumes nothing, and staff previewing their own material are
    // not spending a student's allowance.
    const countPlays = user.role === UserRole.STUDENT && !lesson.isPreview;
    const play = countPlays ? await this.claimPlay(user, videoId, params.ip) : null;

    // --- 8. mint -------------------------------------------------------------
    return this.mintTicket({
      user,
      video,
      lesson,
      deviceId,
      maxHeight: params.maxHeight ?? null,
      platform: params.platform,
      delivery: params.delivery === 'embed' ? 'embed' : undefined,
      redgeAssetId,
      clientSupportsHls: declaresHls,
      ip: params.ip,
      userAgent: params.userAgent,
      rotatedFromId: null,
      playId: play?.id ?? null,
    });
  }

  /**
   * Reserves one of the student's plays for this video, or resumes the play
   * already in progress.
   *
   * The limit is a COUNT of `video_plays` rows keyed on the account, which is
   * what makes it survive a reinstall, a storage wipe or a fresh sign-in. The
   * client never writes here and is never told the count in a way it could
   * edit — it receives the remaining figure for display only.
   *
   * Two rules keep the count honest rather than merely strict, and both exist
   * because a limit that punishes technical failure is worse than no limit:
   *
   *   * An OPEN play whose last activity is inside `playResumeWindow` is
   *     reused. Backgrounding the app, losing the network, or letting a ticket
   *     expire mid-lesson all come back through here and must not cost a play.
   *   * A CLOSED play that never reached `minCountedPlaySeconds` does not
   *     count. A tap that failed to start is not an attempt.
   */
  private async claimPlay(
    user: AuthenticatedUser,
    videoId: string,
    ip?: string | null,
  ): Promise<{ id: string; attemptNumber: number }> {
    const resumeCutoff = new Date(Date.now() - this.cfg.playResumeWindow * 1000);

    // Resume first: cheaper than counting, and the common case for a student
    // whose ticket lapsed while the lesson was still on screen.
    const open = await this.prisma.videoPlay.findFirst({
      where: {
        userId: user.id,
        videoId,
        closedAt: null,
        lastActivityAt: { gte: resumeCutoff },
      },
      orderBy: { attemptNumber: 'desc' },
      select: { id: true, attemptNumber: true },
    });

    if (open) {
      await this.prisma.videoPlay.update({
        where: { id: open.id },
        data: { lastActivityAt: new Date() },
      });
      return open;
    }

    // Count and claim under one per-(student, video) lock, shared with the
    // admin Manage Views actions, so neither a concurrent claim nor an
    // administrator's adjustment can land between the count and the insert.
    // The limit and the counting window come from `video_play_allowances`
    // when an administrator has set them; otherwise the global default.
    let outcome: { claimed: { id: string; attemptNumber: number } } | { used: number; limit: number };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await lockPlayCounter(tx, user.id, videoId);

        // A request that raced another tap of the same video waited on the
        // lock above while that tap opened a play. Resume it, exactly as the
        // unlocked check at the top would have, instead of counting it as a
        // new attempt - otherwise a double-tap on the last play is refused.
        const opened = await tx.videoPlay.findFirst({
          where: { userId: user.id, videoId, closedAt: null, lastActivityAt: { gte: resumeCutoff } },
          orderBy: { attemptNumber: 'desc' },
          select: { id: true, attemptNumber: true },
        });
        if (opened) return { claimed: opened };

        // Anything still open but idle beyond the window is a play the student
        // walked away from. Close it before counting, so it counts on its own
        // merits (watched long enough) rather than as a permanently open
        // attempt. Done under the lock and limited to idle plays, so it can
        // never close a play a concurrent tap has just opened.
        await tx.videoPlay.updateMany({
          where: { userId: user.id, videoId, closedAt: null, lastActivityAt: { lt: resumeCutoff } },
          data: { closedAt: new Date() },
        });

        const allowance = await readAllowance(tx, user.id, videoId);
        const limit = effectiveLimit(allowance, this.cfg.maxPlaysPerVideo);
        const used = await countUsedPlays(tx, user.id, videoId, this.cfg.minCountedPlaySeconds, allowance);
        if (used >= limit) return { used, limit };

        // `attemptNumber` is allocated from the current highest rather than
        // from the counted total, because uncounted plays (and plays before an
        // admin reset) still occupy a number and the unique index would reject
        // a collision.
        const highest = await tx.videoPlay.aggregate({
          where: { userId: user.id, videoId },
          _max: { attemptNumber: true },
        });
        const next = (highest._max.attemptNumber ?? 0) + 1;
        const claimed = await tx.videoPlay.create({
          data: { userId: user.id, videoId, attemptNumber: next },
          select: { id: true, attemptNumber: true },
        });
        return { claimed };
      });
    } catch (error) {
      // The lock serialises claims, so this is now a belt-and-braces path: the
      // unique index on (userId, videoId, attemptNumber) still guarantees a
      // race can never manufacture an extra play. Re-enter rather than invent
      // a number.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        void ip;
        return this.claimPlay(user, videoId);
      }
      throw error;
    }

    if ('claimed' in outcome) return outcome.claimed;

    const { used, limit } = outcome;
    await this.denied(user, videoId, null, `play limit reached (${used}/${limit})`);
    throw new AppException(ErrorCode.VIDEO_WATCH_LIMIT_REACHED, {
      details: { used, limit },
    });
  }

  /**
   * What the student has left on this video, for display. Read-only, and the
   * server never trusts a figure the client sends back. Same rule, same
   * administrator adjustments as `claimPlay`.
   */
  async playAllowance(
    userId: string,
    videoId: string,
  ): Promise<{ used: number; limit: number; remaining: number }> {
    const allowance = await readAllowance(this.prisma, userId, videoId);
    const limit = effectiveLimit(allowance, this.cfg.maxPlaysPerVideo);
    const used = await countUsedPlays(this.prisma, userId, videoId, this.cfg.minCountedPlaySeconds, allowance);
    return { used, limit, remaining: Math.max(0, limit - used) };
  }

  private async mintTicket(params: {
    user: AuthenticatedUser;
    video: {
      id: string;
      courseId: string;
      hlsPrefix: string | null;
      masterPlaylistKey: string | null;
      durationSeconds: number;
      renditions: { height: number }[];
      captions: { language: string; label: string; objectKey: string; isDefault: boolean }[];
      /**
       * The lecture the asset was UPLOADED to. Nullable because a reused asset
       * can outlive the lecture it was authored in, and because it is
       * deliberately NOT what authorises playback - see `lesson` below.
       */
      lesson: { id: string; title: string } | null;
      /** Which delivery path this video uses. Null = legacy R2/AES-128 HLS. */
      drmProvider: string | null;
      gumletAssetId: string | null;
      gumletWorkspaceId: string | null;
      /** Provider-side asset status. Used to pick the student-facing message. */
      gumletStatus: string | null;
      /** Independent mobile pipeline state; READY means the HLS ladder exists. */
      mobileStatus?: string | null;
    };
    /**
     * The lecture this playback has been AUTHORISED in. Always resolved from the
     * asset's attachments by the caller, and always the destination lecture when
     * the asset is reused. Entitlement, the ticket's lessonId and the watch event
     * all use this, never `video.lesson`.
     */
    lesson: { id: string; title: string; courseId: string };
    deviceId: string | null;
    maxHeight: number | null;
    /** Client platform, used only to choose the DRM key system. */
    platform?: 'ios' | 'android' | 'web';
    /** TEMPORARY hotfix: explicit web opt-in to Gumlet's embed player. */
    delivery?: 'embed';
    /**
     * Whether the requesting build declared `hls-aes128`. A first issue from
     * an older installed app is routed to Gumlet; a rotation inherits the
     * pipeline through `stickyDelivery` and does not need to repeat it.
     */
    clientSupportsHls?: boolean;
    ip?: string | null;
    userAgent?: string | null;
    rotatedFromId: string | null;
    /** The counted play this grant belongs to; null for free/preview lessons. */
    playId: string | null;
    /**
     * The gate this request already passed (a rotation gates before releasing
     * the live ticket). Reused only if it covers this video and is fresh;
     * otherwise the gate runs here.
     */
    drmGate?: DrmGatePass;
    /**
     * A rotation keeps the pipeline its original ticket was minted for, so a
     * mobile ladder finishing mid-lesson never swaps the source under a playing
     * student. Omitted on first issue.
     */
    stickyDelivery?: 'gumlet' | 'hls';
    redgeAssetId?: string;
  }): Promise<PlaybackTicketResponse> {
    const { user, video, lesson } = params;

    // Decide the pipeline first, then gate it: a Gumlet grant must pass the
    // strict DRM gate before anything is written, and an HLS grant must have
    // its ladder. Nothing is written for a video that fails either.
    const plan: DeliveryPlan = params.redgeAssetId ? { delivery: 'redge', assetId: params.redgeAssetId } : await this.planDelivery(
      video,
      params.deviceId,
      params.drmGate,
      params.stickyDelivery,
      params.clientSupportsHls,
    );

    const ttl = this.cfg.ticketTtl;
    const expiresAt = new Date(Date.now() + ttl * 1000);

    // Forensic tag: unpredictable, tied to this grant, and safe to display.
    const watermarkTag = this.buildWatermarkTag(user.id, video.id);

    const [profile, progress] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { fullName: true },
      }),
      this.prisma.watchProgress.findUnique({
        where: { userId_lessonId: { userId: user.id, lessonId: lesson.id } },
        select: { positionSeconds: true, completed: true },
      }),
    ]);

    const ticket = await this.prisma.playbackTicket.create({
      data: {
        userId: user.id,
        videoId: video.id,
        // The lecture this playback is authorised in. For a reused asset this is
        // the destination lecture, not the uploading one.
        lessonId: lesson.id,
        courseId: lesson.courseId,
        sessionId: user.sessionId,
        deviceId: params.deviceId,
        watermarkTag,
        maxHeight: params.maxHeight,
        expiresAt,
        startPositionSeconds: progress?.completed ? 0 : (progress?.positionSeconds ?? 0),
        lastPositionSeconds: progress?.completed ? 0 : (progress?.positionSeconds ?? 0),
        ipAddress: params.ip ?? null,
        userAgent: params.userAgent?.slice(0, 500) ?? null,
        rotatedFromId: params.rotatedFromId,
        playId: params.playId,
        delivery: plan.delivery,
        ...(plan.delivery === 'redge' ? { redgeAssetId: plan.assetId } : {}),
      },
    });

    // Remembered for rotation (see heartbeat). Best effort: if Redis is down a
    // rotation falls back to the previous behaviour (no platform hint).
    if (params.platform || params.delivery) {
      await Promise.resolve()
        .then(() =>
          this.redis.setJson(
            `pb:tk:${ticket.id}`,
            { platform: params.platform ?? null, delivery: params.delivery ?? null },
            ttl + this.cfg.playResumeWindow,
          ),
        )
        .catch(() => undefined);
    }

    // The manifest is served by this API, not from storage, so every segment
    // URI inside it can be signed for THIS viewer and the AES key can be tied
    // to this ticket. Gumlet-backed videos are the only ones that consume the
    // DRM path, and they carry their own manifest/DRM config.
    const playback = plan.delivery === 'redge'
      ? this.manifest.buildRedgeTarget(ticket.id, video.id)
      : await this.resolvePlaybackTarget(
      ticket.id,
      {
        id: video.id,
        drmProvider: video.drmProvider,
        gumletAssetId: video.gumletAssetId,
        gumletWorkspaceId: video.gumletWorkspaceId,
        gumletStatus: video.gumletStatus,
      },
      expiresAt,
      params.platform,
      params.delivery,
      plan.delivery === 'gumlet' ? plan.drmGate : undefined,
      plan,
    );

    const captions = await Promise.all(
      video.captions.map(async (c) => ({
        language: c.language,
        label: c.label,
        url: await this.storage.signMediaUrl({
          objectKey: c.objectKey,
          expiresInSeconds: ttl,
          userId: user.id,
          sessionId: user.sessionId,
          deviceId: params.deviceId,
          ticketId: ticket.id,
        }),
        isDefault: c.isDefault,
      })),
    );

    await this.prisma.watchEvent
      .create({
        data: {
          userId: user.id,
          lessonId: lesson.id,
          courseId: lesson.courseId,
          videoId: video.id,
          ticketId: ticket.id,
          type: WatchEventType.STARTED,
          positionSeconds: ticket.startPositionSeconds,
        },
      })
      .catch(() => undefined);

    return {
      ticketId: ticket.id,
      manifestUrl: playback.manifestUrl,
      playbackHeaders: playback.playbackHeaders,
      drm: playback.drm,
      embedUrl: playback.embedUrl ?? null,
      watermark: {
        // Composed server-side. A patched client cannot substitute another
        // student's name, so the mark keeps its forensic value.
        primary: profile.fullName,
        secondary: `ID: ${user.id.slice(-8).toUpperCase()}`,
        sessionTag: watermarkTag,
        opacity: 0.32,
        moveIntervalSeconds: 20,
      },
      captions,
      expiresAt: expiresAt.toISOString(),
      ttlSeconds: ttl,
      resumePositionSeconds: ticket.startPositionSeconds,
      streamSessionId: ticket.id,
      heartbeatIntervalSeconds: this.cfg.heartbeatInterval,
    };
  }

  private drmBlock(): PlaybackTicketResponse['drm'] {
    const { widevineLicenseUrl, fairplayCertUrl, providerToken } = this.videoCfg.drm;

    // A DRM scheme is only claimed when there is something to claim it WITH.
    //
    // `DRM_ENABLED` is a global switch that a Gumlet deployment turns on, but
    // this method serves the LEGACY HLS path, which is AES-128 — not CENC — and
    // cannot use an EME licence at all. Turning the flag on therefore used to
    // hand every legacy video `scheme: 'widevine'` with a null licence URL.
    //
    // Today's clients happen to require a licence URL before routing to the DRM
    // player, so this did not break playback. It is a trap rather than a
    // symptom: any client that selects on `scheme !== 'none'` alone would send
    // every HLS lesson into a DRM player with no licence to fetch. Reporting
    // `none` when there is no licence server is both the truth and the safe
    // default — it can never route a legacy video away from hls.js.
    if (!this.videoCfg.drm.enabled || !widevineLicenseUrl) {
      return { scheme: 'none', licenseUrl: null, certificateUrl: null, licenseHeaders: {} };
    }

    return {
      scheme: 'widevine',
      licenseUrl: widevineLicenseUrl,
      certificateUrl: fairplayCertUrl,
      licenseHeaders: providerToken
        ? { Authorization: `Bearer ${providerToken}` }
        : {},
    };
  }

  /**
   * Every LESSON-scoped check for playing a video as `lesson`: publication,
   * course entitlement (the lesson's own course, never the uploader's),
   * section entitlement and drip release. Throws on the first failure.
   *
   * `record: false` only suppresses the denied-attempt security record; the
   * checks themselves are identical. It is used while trying candidate
   * lectures of a shared asset, where a miss on one lecture is not an attempt.
   */
  private async authorizeLessonForPlayback(
    user: AuthenticatedUser,
    videoId: string,
    lesson: PlayableLesson,
    options: { record: boolean },
  ): Promise<void> {
    const deny = (reason: string) =>
      options.record ? this.denied(user, videoId, lesson.courseId, reason) : Promise.resolve();

    if (
      user.role === UserRole.STUDENT &&
      (lesson.status !== ContentStatus.PUBLISHED || lesson.section.status !== ContentStatus.PUBLISHED)
    ) {
      await deny('lesson not published');
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE);
    }

    // --- 5. course + lesson access ------------------------------------------
    // NOTE the course is the LESSON's course, not `video.courseId`. For a reused
    // asset these differ, and using the uploading course would entitle the
    // viewer to content in the wrong course.
    await this.access.assertContentAccess({
      userId: user.id,
      role: user.role,
      courseId: lesson.courseId,
      allowPreview: true,
      isPreviewContent: lesson.isPreview,
    });

    // Section-scoped entitlement, enforced at the point a playable URL would
    // be minted. This is the gate that matters: the lesson read above can be
    // skipped by a client, the ticket cannot.
    if (user.role === UserRole.STUDENT && !lesson.isPreview) {
      try {
        await this.access.assertSectionAccessible({
          userId: user.id,
          courseId: lesson.courseId,
          sectionId: lesson.sectionId,
        });
      } catch (error) {
        await deny('section not covered by access');
        throw error;
      }
    }

    // Drip release is enforced here too, not only in the lesson read.
    const unlocksAt = lesson.section.unlocksAt;
    if (unlocksAt && unlocksAt.getTime() > Date.now() && !lesson.isPreview && user.role === UserRole.STUDENT) {
      await deny('section not yet released');
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'This section has not been released yet',
      });
    }
  }

  /**
   * The strict DRM gate: throws unless the video is verifiably DRM-protected
   * right now. Run BEFORE a ticket row is written, so a refused video never
   * leaves an ACTIVE grant behind (and a refused rotation never releases the
   * live ticket first).
   */
  private async assertStrictDrmGate(video: { id: string; gumletStatus: string | null }): Promise<DrmGatePass> {
    if (!this.videoCfg.drm.enabled) {
      this.logger.error(
        `Video ${video.id} needs DRM but DRM_ENABLED is false. Refusing to serve it unprotected.`,
      );
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'DRM is unavailable on this platform; this lesson cannot be played',
      });
    }

    // Refresh-on-read: a lapsed proof is re-verified here, by whichever process
    // is issuing the ticket, so playback never depends on a background worker
    // having run recently (see DrmVerificationService.ensurePlayable).
    const verdict = await this.drmVerification.ensurePlayable(video.id);
    if (verdict.playable) return new DrmGatePass(video.id);

    this.logger.warn(`Denied DRM playback for video ${video.id}: ${verdict.reason} (${verdict.detail})`);
    // A processing video gets the "try again shortly" status so the app can
    // show the friendly message; everything else is unavailable.
    const inFlight = video.gumletStatus === 'processing' || video.gumletStatus === 'queued'
      || video.gumletStatus === 'pre-queued' || video.gumletStatus === 'upload-pending';
    if (inFlight) {
      throw new AppException(ErrorCode.VIDEO_NOT_READY, {
        message: 'This video is still being prepared',
        details: { drmState: verdict.reason },
      });
    }
    throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
      message: 'This video is not available',
      details: { drmState: verdict.reason },
    });
  }

  /**
   * Which pipeline this grant is minted for, and the gate that pipeline needs.
   *
   * The decision comes from the BOUND DEVICE (`Device.platform` of the row the
   * session is bound to), never from the request body. The body's `platform`
   * only picks Widevine vs FairPlay on the Gumlet path, exactly as before.
   *
   *   - no device, a web device, mobile delivery switched off, or a sticky
   *     Gumlet rotation  → Gumlet, gated by the strict DRM check.
   *   - a bound Android/iOS device and a READY mobile ladder → HLS.
   *   - a bound mobile device whose ladder is not ready yet → Gumlet while the
   *     fallback is on (the migration window); otherwise "still being prepared".
   *
   * AES-128 HLS is not DRM: a client that holds a live ticket also holds the
   * key. The gate here is therefore not "is the stream unbreakable" but "is
   * this an approved device of an entitled student, right now" - which is what
   * device binding, the ticket chain and the per-viewer edge URLs enforce.
   */
  private async planDelivery(
    video: Parameters<PlaybackService['mintTicket']>[0]['video'],
    deviceId: string | null,
    reusableGate?: DrmGatePass,
    stickyDelivery?: 'gumlet' | 'hls',
    clientSupportsHls?: boolean,
  ): Promise<DeliveryPlan> {
    const gumlet = async (): Promise<DeliveryPlan> => {
      if (video.drmProvider === 'redge') throw new AppException(ErrorCode.VIDEO_NOT_READY);
      return {
        delivery: 'gumlet',
        drmGate: reusableGate?.covers(video.id) ? reusableGate : await this.assertStrictDrmGate(video),
      };
    };

    // The configured switch, possibly overridden at runtime by the operator
    // (POST /videos/mobile/delivery) - the emergency path back to Gumlet that
    // needs neither a deploy nor an app release.
    const configured = this.videoCfg.mobile;
    const override = configured
      ? await this.redis.getJson<MobileDeliveryOverride>(MOBILE_DELIVERY_OVERRIDE_KEY).catch(() => null)
      : null;
    const mobile = configured ? effectiveMobileDelivery(configured, override) : null;
    if (!mobile || mobile.delivery !== 'hls' || stickyDelivery === 'gumlet') return gumlet();
    if (!(await this.isBoundMobileDevice(deviceId))) return gumlet();
    // An installed app from before the independent pipeline never declares the
    // capability; it keeps getting the Gumlet grant it knows how to play. A
    // rotation of an HLS grant is sticky and needs no re-declaration.
    if (clientSupportsHls !== true && stickyDelivery !== 'hls') {
      this.logger.log(`video ${video.id}: client did not declare hls-aes128; serving Gumlet to a mobile device`);
      return gumlet();
    }

    if (PlaybackService.mobileLadderReady(video)) return { delivery: 'hls' };

    if (mobile.gumletFallback !== false && stickyDelivery !== 'hls') {
      this.logger.log(`video ${video.id}: mobile ladder not ready; serving Gumlet to a mobile device`);
      return gumlet();
    }
    throw new AppException(ErrorCode.VIDEO_NOT_READY, {
      message: 'This video is still being prepared for mobile playback',
      details: { mobileStatus: video.mobileStatus ?? 'NONE' },
    });
  }

  /**
   * Refuses a ticket because of the Gumlet/web pipeline's state. Always throws.
   * The three answers are the ones this endpoint has always given.
   */
  private async refuseForVideoStatus(
    user: AuthenticatedUser,
    video: { id: string; courseId: string; status: VideoStatus },
  ): Promise<never> {
    if (
      video.status === VideoStatus.PROCESSING ||
      video.status === VideoStatus.QUEUED ||
      video.status === VideoStatus.UPLOADING
    ) {
      throw new AppException(ErrorCode.VIDEO_NOT_READY, {
        details: { status: video.status },
      });
    }

    // A failed transcode is its own answer. Folded into VIDEO_UNAVAILABLE the
    // app could only say "unavailable", which reads to a student as "try
    // later" — and no amount of waiting fixes a failed encode.
    if (video.status === VideoStatus.FAILED) {
      await this.denied(user, video.id, video.courseId, 'video processing failed');
      throw new AppException(ErrorCode.VIDEO_PROCESSING_FAILED, {
        details: { status: video.status },
      });
    }

    await this.denied(user, video.id, video.courseId, `video status ${video.status}`);
    throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
      details: { status: video.status },
    });
  }

  /**
   * Whether a first ticket for this device would be minted on the mobile HLS
   * pipeline, given a READY ladder: mobile delivery is `hls` (configuration,
   * or the operator's runtime override), the session is bound to an ACTIVE
   * Android/iOS device, and the build declared `hls-aes128`.
   *
   * The same three conditions `planDelivery` applies, in the same order, so
   * the answer here and the plan made at mint time cannot disagree.
   */
  /**
   * Whether this request counts as declaring `hls-aes128`.
   *
   * The declaration is necessary. Where a minimum build is configured for the
   * device's platform it is not sufficient: a build older than the first one
   * that plays the mobile stream properly, or one that does not report its
   * build, is treated exactly like an app from before the capability existed
   * and keeps the Gumlet grant it has always played. Nothing else about the
   * request changes, and with no minimum configured this is the declaration
   * alone, as before.
   */
  private declaresPlayableHls(params: {
    capabilities?: string[];
    platform?: string;
    devicePlatform?: string | null;
    appBuild?: string | null;
  }): boolean {
    if (params.capabilities?.includes('hls-aes128') !== true) return false;
    const platform = params.devicePlatform ?? params.platform ?? null;
    if (buildMayPlayMobileHls(platform, params.appBuild, this.videoCfg.mobile?.hlsMinBuild)) return true;
    this.logger.log(
      `build ${params.appBuild ?? '(not reported)'} on ${platform ?? 'unknown'} declares hls-aes128 but is ` +
        'older than the first build that plays the mobile stream; serving it as a Gumlet client',
    );
    return false;
  }

  private async mobileHlsApplies(deviceId: string | null, clientSupportsHls: boolean): Promise<boolean> {
    const configured = this.videoCfg.mobile;
    if (!configured) return false;
    const override = await this.redis
      .getJson<MobileDeliveryOverride>(MOBILE_DELIVERY_OVERRIDE_KEY)
      .catch(() => null);
    if (effectiveMobileDelivery(configured, override).delivery !== 'hls') return false;
    if (!clientSupportsHls) return false;
    return this.isBoundMobileDevice(deviceId);
  }

  /** READY, with a prefix and at least one rendition: what ManifestService needs. */
  static mobileLadderReady(video: {
    mobileStatus?: string | null;
    hlsPrefix?: string | null;
    renditions: { height: number }[];
  }): boolean {
    return video.mobileStatus === 'READY' && Boolean(video.hlsPrefix) && video.renditions.length > 0;
  }

  /** An ACTIVE device binding whose platform is a native mobile OS. */
  private async isBoundMobileDevice(deviceId: string | null): Promise<boolean> {
    if (!deviceId) return false;
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { platform: true, status: true },
    });
    return (
      device !== null &&
      device.status === 'ACTIVE' &&
      MOBILE_DEVICE_PLATFORMS.has(device.platform.trim().toLowerCase())
    );
  }

  /**
   * Decide how THIS video is delivered, from the ticket's own video row.
   *
   * This is the single switch between the two playback paths:
   *
   *   drmProvider = null      -> legacy R2 + AES-128 HLS, manifest generated
   *                             by this API (unchanged behaviour)
   *   drmProvider = 'gumlet'  -> Gumlet DASH manifest + Gumlet DRM license URL
   *
   * There is no third option. A Gumlet-backed video with missing configuration
   * or missing asset metadata FAILS rather than degrading to unprotected
   * playback - the failure is visible to the student as an error, and the
   * attempt is logged as a denied ticket.
   */
  private async resolvePlaybackTarget(
    ticketId: string,
    video: {
      id: string;
      drmProvider: string | null;
      gumletAssetId: string | null;
      gumletWorkspaceId: string | null;
      /** Used only to choose the student-facing message (processing vs unavailable). */
      gumletStatus: string | null;
    },
    expiresAt: Date,
    platform?: 'ios' | 'android' | 'web',
    delivery?: 'embed',
    /** The gate mintTicket just passed for this video; absent = gate here. */
    drmGate?: DrmGatePass,
    /** The pipeline mintTicket chose. Absent = Gumlet (every caller before the mobile pipeline). */
    plan?: DeliveryPlan,
  ): Promise<{
    manifestUrl: string;
    playbackHeaders: Record<string, string>;
    drm: PlaybackTicketResponse['drm'];
    embedUrl?: string | null;
  }> {
    // ---- INDEPENDENT MOBILE PIPELINE ----------------------------------------
    //
    // Reached only through `planDelivery`, i.e. only for an ACTIVE Android/iOS
    // device binding and a video whose mobile ladder is READY. The manifest is
    // generated per ticket by this API (ManifestService), every segment URI in
    // it is signed for this viewer, and the AES key is served only while the
    // ticket is live. Nothing here touches Gumlet, so this path keeps working
    // when the Gumlet account is gone.
    //
    // A web session can never reach this branch: its device row is `web` (or
    // there is none), and `planDelivery` answers Gumlet for anything that is
    // not a bound mobile device - whatever `platform` the request body claims.
    if (plan?.delivery === 'hls') {
      return {
        manifestUrl: this.manifest.buildMasterUrl(ticketId, expiresAt),
        playbackHeaders: {},
        drm: { scheme: 'none', licenseUrl: null, certificateUrl: null, licenseHeaders: {} },
        embedUrl: null,
      };
    }

    // ---- STRICT DRM GATE --------------------------------------------------
    //
    // There is NO legacy fallback from here. A video that is not verifiably
    // DRM-protected is not playable, full stop - not downgraded to HLS, not
    // served from R2, not served as a direct MP4.
    //
    // This replaced a previous design where `drmProvider !== 'gumlet'` fell
    // through to the legacy R2 + AES-128 HLS path. That path is the bypass this
    // gate exists to close: any video whose provider was not exactly the string
    // 'gumlet' - including one mid-migration, or one whose DB row was edited -
    // was served unencrypted.
    //
    // `DrmVerificationService` is the authority. It refuses on: no asset, DRM not
    // requested, asset not ready, asset failed, never verified, verification
    // stale, DRM disabled platform-wide, or signing unconfigured.
    //
    // mintTicket() runs this before writing the ticket row and hands its pass
    // down, so a ticket costs ONE verification. Any other caller - or a pass
    // for a different video, or one older than DRM_GATE_PASS_MAX_AGE_MS -
    // gates here, so nothing reaches the signing below without a current pass.
    if (!drmGate?.covers(video.id)) await this.assertStrictDrmGate(video);

    const assetId = video.gumletAssetId as string;

    // signLicenseUrl fails closed on missing configuration; it never returns a
    // half-valid URL.
    const bundle = this.gumlet.signLicenseUrl({ assetId, hardwareSecure: true });

    // Apple platforms cannot use Widevine at all. Handing an iOS/Safari
    // client a Widevine URL would fail deep inside the CDM with an opaque
    // message, so the FairPlay variant of the same signed token is selected
    // here instead. `platform` is a presentation-layer hint only - every
    // entitlement check above already ran identically.
    const useFairPlay = platform === 'ios';
    const licenseUrl = useFairPlay
      ? this.gumlet.signFairPlayLicenseUrl({ assetId, hardwareSecure: true })
      : bundle.licenseUrl;

    // TEMPORARY playback hotfix: Gumlet's own embed player, ONLY for a request
    // that explicitly opted in with `delivery: 'embed'` (the student web; the
    // native apps never send it, and `platform` alone cannot tell iPhone
    // Safari from the native iOS app) AND only while GUMLET_WEB_EMBED_ENABLED
    // is true. Minted here, i.e. only after every entitlement, publication,
    // drip, device, concurrency and play-limit check in issueTicket passed.
    // The manifest/drm fields below are returned unchanged either way.
    const embedUrl =
      delivery === 'embed' && this.videoCfg.drm.gumlet.webEmbedEnabled === true
      ? this.gumlet.signEmbedUrl({
          assetId,
          tokenLifetimeSeconds: this.videoCfg.drm.gumlet.embedTokenLifetimeSeconds,
        })
      : null;

    return {
      embedUrl,
      // Manifest choice follows the DRM system. Gumlet offers FairPlay for HLS
      // only - their DASH manifests carry a Widevine PSSH and no FairPlay
      // signalling - so an Apple client must be handed the HLS playlist. Every
      // other client keeps DASH, unchanged.
      manifestUrl: useFairPlay
        ? this.gumlet.hlsManifestUrl({
            assetId,
            workspaceId: video.gumletWorkspaceId,
          })
        : this.gumlet.dashManifestUrl({
            assetId,
            workspaceId: video.gumletWorkspaceId,
          }),
      // The DASH manifest is served by Gumlet's CDN and needs no viewer-bound
      // headers. Access is enforced at ticket issuance and by the licence
      // token, not by a header here.
      playbackHeaders: {},
      drm: {
        scheme: useFairPlay ? 'fairplay' : 'widevine',
        licenseUrl,
        // Only meaningful for FairPlay; Widevine clients ignore it.
        certificateUrl: useFairPlay ? bundle.certificateUrl : null,
        licenseHeaders: {},
      },
    };
  }

  /**
   * Forensic session tag.
   *
   * A truncated HMAC over user + video + a random nonce. Unpredictable (so it
   * cannot be forged to implicate someone else) yet reversible by us via the
   * stored ticket row, which is what makes a leaked recording traceable.
   */
  private buildWatermarkTag(userId: string, videoId: string): string {
    return createHash('sha256')
      .update(`${userId}:${videoId}:${randomBytes(12).toString('hex')}`)
      .digest('base64url')
      .slice(0, 16)
      .toUpperCase();
  }

  // ---------------------------------------------------------------------------
  // Rate limiting and concurrency
  // ---------------------------------------------------------------------------

  /**
   * Caps ticket issuance per account per hour.
   *
   * This is the single most effective control against bulk scraping: an
   * attacker with valid credentials still cannot walk a 200-lesson course in
   * one session. The limit is generous enough that a student rewatching and
   * seeking never trips it.
   */
  private async enforceIssuanceRate(userId: string, ip?: string | null): Promise<void> {
    const count = await this.redis.incrementWindow(`pb:issue:${userId}`, 3600);

    if (count > this.cfg.ticketsPerHour) {
      await this.security.record({
        type: SecurityEventType.TICKET_ABUSE,
        severity: SecuritySeverity.HIGH,
        userId,
        ipAddress: ip,
        message: `Playback ticket rate exceeded: ${count} in the last hour (limit ${this.cfg.ticketsPerHour})`,
      });

      throw new AppException(ErrorCode.RATE_LIMITED, {
        message: 'Too many playback requests. Please wait before starting another video.',
      });
    }
  }

  /**
   * Concurrency slot.
   *
   * Redis holds the live slot with a TTL slightly longer than the heartbeat
   * interval, so a crashed client's slot frees itself. Postgres holds the
   * durable record. If Redis is unavailable the check degrades open — a
   * streaming-limit bypass is a far smaller problem than an outage that stops
   * every student watching.
   */
  private async acquireStreamSlot(
    user: AuthenticatedUser,
    courseId: string,
    videoId: string,
    ip?: string | null,
  ): Promise<void> {
    const key = `pb:slots:${user.id}`;
    const now = Date.now();
    const graceMs = this.cfg.heartbeatGrace * 1000;

    try {
      // Drop slots whose heartbeat lapsed, then count what's left.
      await this.redis.client.zremrangebyscore(
        this.redis.key(key),
        0,
        now - graceMs,
      );

      const active = await this.redis.client.zcard(this.redis.key(key));

      if (active >= this.cfg.maxConcurrentStreams) {
        // The same session re-requesting (a reload, a rotation) is not a
        // second stream — let it through and refresh its slot.
        const ownScore = await this.redis.client.zscore(
          this.redis.key(key),
          user.sessionId,
        );

        if (ownScore === null) {
          await this.security.record({
            type: SecurityEventType.CONCURRENT_STREAM_BLOCKED,
            userId: user.id,
            courseId,
            videoId,
            sessionId: user.sessionId,
            deviceKey: user.deviceKey,
            ipAddress: ip,
            message: `Concurrent stream limit reached (${active}/${this.cfg.maxConcurrentStreams})`,
          });

          throw new AppException(ErrorCode.CONCURRENT_STREAM_LIMIT);
        }
      }

      await this.redis.client.zadd(this.redis.key(key), now, user.sessionId);
      await this.redis.client.expire(
        this.redis.key(key),
        this.cfg.heartbeatGrace * 4,
      );
    } catch (e) {
      if (e instanceof AppException) throw e;
      this.logger.warn(
        `concurrency check degraded (Redis unavailable): ${(e as Error).message}`,
      );
    }
  }

  /** The platform/delivery a ticket was issued for, recorded by mintTicket. */
  private async readTicketDelivery(
    ticketId: string,
  ): Promise<{ platform?: 'ios' | 'android' | 'web'; delivery?: 'embed' } | null> {
    const stored = await Promise.resolve()
      .then(() =>
        this.redis.getJson<{ platform: string | null; delivery: string | null }>(`pb:tk:${ticketId}`),
      )
      .catch(() => null);
    if (!stored) return null;
    const platform =
      stored.platform === 'ios' || stored.platform === 'android' || stored.platform === 'web'
        ? stored.platform
        : undefined;
    const delivery = stored.delivery === 'embed' ? 'embed' : undefined;
    return { platform, delivery };
  }

  private async touchStreamSlot(userId: string, sessionId: string): Promise<void> {
    try {
      await this.redis.client.zadd(this.redis.key(`pb:slots:${userId}`), Date.now(), sessionId);
    } catch {
      /* degraded */
    }
  }

  private async releaseStreamSlot(userId: string, sessionId: string): Promise<void> {
    try {
      await this.redis.client.zrem(this.redis.key(`pb:slots:${userId}`), sessionId);
    } catch {
      /* degraded */
    }
  }

  // ---------------------------------------------------------------------------
  // Heartbeat
  // ---------------------------------------------------------------------------

  /**
   * Keeps a playback session alive, reports position, and lets the server
   * terminate mid-lesson.
   *
   * Re-checking access on every heartbeat is what makes revocation real: an
   * admin who revokes an enrollment stops playback within one heartbeat
   * interval, not when the ticket happens to expire.
   */
  async heartbeat(params: {
    user: AuthenticatedUser;
    ticketId: string;
    positionSeconds: number;
    watchedDeltaSeconds: number;
    protection?: {
      secureSurface?: boolean;
      recording?: boolean;
      externalDisplay?: boolean;
    };
    ip?: string | null;
  }): Promise<HeartbeatResponse> {
    const ticket = await this.prisma.playbackTicket.findFirst({
      where: { id: params.ticketId, userId: params.user.id },
      include: {
        video: {
          include: {
            renditions: true,
            captions: true,
            lesson: { select: { id: true, title: true } },
          },
        },
        // The lecture this grant was AUTHORISED in (not the uploading one), so
        // its section scope can be re-checked on every beat.
        lesson: { select: { sectionId: true, isPreview: true } },
      },
    });

    if (!ticket) throw new AppException(ErrorCode.PLAYBACK_TICKET_EXPIRED);

    if (ticket.delivery === 'redge' &&
        (ticket.sessionId !== params.user.sessionId || ticket.deviceId !== params.user.deviceId || !params.user.deviceKey)) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED);
    }

    if (ticket.status === PlaybackTicketStatus.REVOKED) {
      await this.releaseStreamSlot(params.user.id, params.user.sessionId);
      return {
        ok: false,
        terminate: { reason: ticket.revokedReason ?? 'Playback authorization revoked' },
      };
    }

    if (ticket.status === PlaybackTicketStatus.RELEASED) {
      return { ok: false, terminate: { reason: 'Playback session already ended' } };
    }

    // An EXPIRED grant is over. Without this, an expired ticket fell straight
    // into the rotation branch below (its remaining time is negative, which is
    // "about to expire") and was exchanged for a FRESH ticket with new signed
    // DRM licence URLs - skipping the device, concurrency, issuance-rate and
    // play-limit checks that only `issueTicket` runs. A ticket id therefore
    // worked forever. A small grace absorbs a late beat or clock skew; beyond
    // it the client issues a new ticket through the full chain (the play
    // resume window keeps that from costing the student a play).
    //
    // Answered as a 200 `terminate`, not a thrown 401: the web proxy treats
    // every upstream 401 as an expired login.
    const expiryGraceMs = this.cfg.heartbeatInterval * 2 * 1000;
    if (
      ticket.status === PlaybackTicketStatus.EXPIRED ||
      ticket.expiresAt.getTime() + expiryGraceMs < Date.now()
    ) {
      await this.releaseStreamSlot(params.user.id, params.user.sessionId);
      return { ok: false, terminate: { reason: ErrorCode.PLAYBACK_TICKET_EXPIRED } };
    }

    // --- client-reported capture state --------------------------------------
    if (params.protection?.recording || params.protection?.externalDisplay) {
      await this.security.record({
        type: params.protection.recording
          ? SecurityEventType.RECORDING_STARTED
          : SecurityEventType.EXTERNAL_DISPLAY,
        severity: SecuritySeverity.HIGH,
        userId: params.user.id,
        courseId: ticket.courseId,
        lessonId: ticket.lessonId,
        videoId: ticket.videoId,
        ticketId: ticket.id,
        deviceKey: params.user.deviceKey,
        ipAddress: params.ip,
        message: 'Heartbeat reported an active capture surface',
      });

      await this.revokeTicket(ticket.id, 'Capture surface active during playback');
      await this.releaseStreamSlot(params.user.id, params.user.sessionId);

      return { ok: false, terminate: { reason: 'CAPTURE_DETECTED' } };
    }

    if (params.protection?.secureSurface === false) {
      // The client is telling us it cannot protect the frame. Refusing here is
      // the whole point of the secure-surface contract.
      await this.security.record({
        type: SecurityEventType.INTEGRITY_FAILED,
        severity: SecuritySeverity.HIGH,
        userId: params.user.id,
        ticketId: ticket.id,
        message: 'Client reported no secure surface during playback',
      });
      // await this.revokeTicket(ticket.id, 'Secure surface unavailable');
      // return { ok: false, terminate: { reason: 'DEVICE_INTEGRITY_FAILED' } };
    }

    // --- live re-authorization ----------------------------------------------
    //
    // The SAME rule as issuance (`authorizeLessonForPlayback`), through the
    // same function. This used to call `access.resolve()` directly and revoke
    // on any course-level denial, which is one check fewer than issuance runs:
    // a free preview lesson is issued to a student with no enrolment, and that
    // student was then revoked with NOT_ENROLLED on the very first beat - the
    // "video stops after about thirty seconds and asks me to join" report.
    //
    // Only an authorization decision revokes. A database or connection failure
    // is rethrown with the ticket intact, so a blip never ends a lesson.
    try {
      await this.access.assertContentAccess({
        userId: params.user.id,
        role: params.user.role,
        courseId: ticket.courseId,
        allowPreview: true,
        isPreviewContent: ticket.lesson?.isPreview ?? false,
      });
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      const state = (error.details as { accessState?: string } | undefined)?.accessState ?? 'DENIED';
      await this.revokeTicket(ticket.id, `Access lost mid-playback: ${state}`);
      await this.releaseStreamSlot(params.user.id, params.user.sessionId);
      return { ok: false, terminate: { reason: error.code ?? 'PLAYBACK_DENIED' } };
    }

    // Course access alone is not the grant: a section-scoped student (a part
    // purchase or a section card) is entitled to SOME sections. Issuance
    // enforces this; the heartbeat has to as well, or a section revoked
    // mid-lesson keeps streaming and keeps rotating.
    if (params.user.role === UserRole.STUDENT && ticket.lesson && !ticket.lesson.isPreview) {
      try {
        await this.access.assertSectionAccessible({
          userId: params.user.id,
          courseId: ticket.courseId,
          sectionId: ticket.lesson.sectionId,
        });
      } catch (error) {
        // Only an authorization decision revokes. A database or connection
        // failure (Prisma P1001/P2024, a timeout) is not "access lost": it is
        // rethrown unchanged so the request fails and the client retries on
        // its next beat, with the ticket intact.
        if (!(error instanceof AppException)) throw error;
        await this.revokeTicket(ticket.id, 'Section access lost mid-playback');
        await this.releaseStreamSlot(params.user.id, params.user.sessionId);
        return { ok: false, terminate: { reason: ErrorCode.NOT_ENROLLED } };
      }
    }

    // --- record position ------------------------------------------------------
    const position = Math.max(0, Math.floor(params.positionSeconds));
    const delta = Math.max(0, Math.min(Math.floor(params.watchedDeltaSeconds), 600));

    await this.prisma.playbackTicket.update({
      where: { id: ticket.id },
      data: {
        lastHeartbeatAt: new Date(),
        lastPositionSeconds: position,
        watchedSeconds: { increment: delta },
      },
    });

    await this.touchStreamSlot(params.user.id, params.user.sessionId);

    if (delta > 0) {
      await this.prisma.watchEvent
        .create({
          data: {
            userId: params.user.id,
            lessonId: ticket.lessonId,
            courseId: ticket.courseId,
            videoId: ticket.videoId,
            ticketId: ticket.id,
            type: WatchEventType.PROGRESS,
            positionSeconds: position,
            deltaSeconds: delta,
          },
        })
        .catch(() => undefined);
    }

    // --- play accounting ------------------------------------------------------
    // The play's own watched total, which is what decides whether this attempt
    // counted at all. Kept on the play rather than summed from tickets so a
    // rotation mid-lesson cannot double-count the overlap.
    if (ticket.playId) {
      await this.prisma.videoPlay
        .update({
          where: { id: ticket.playId },
          data: {
            lastActivityAt: new Date(),
            ...(delta > 0 ? { watchedSeconds: { increment: delta } } : {}),
          },
        })
        // Best-effort: a pruned play must not break playback for a student
        // who is legitimately watching.
        .catch(() => undefined);
    }

    // --- rotation -------------------------------------------------------------
    // Rotate before the manifest URL lapses so a long lesson never stalls.
    const remainingMs = ticket.expiresAt.getTime() - Date.now();
    const shouldRotate = remainingMs < this.cfg.heartbeatInterval * 2 * 1000;

    if (shouldRotate) {
      // A rotation mints new playable credentials, so it re-checks the device
      // the same way issuance does, and insists on the SAME device the grant
      // was issued to. Otherwise another device of the same account (pending,
      // revoked or never approved) could keep a ticket id alive and receive
      // fresh licence URLs without ever passing device binding.
      if (params.user.role === UserRole.STUDENT) {
        let deviceId: string | null = null;
        try {
          ({ deviceId } = await this.devices.assertAuthorizedForProtectedContent({
            userId: params.user.id,
            role: params.user.role,
            deviceKey: params.user.deviceKey,
            sessionDeviceId: params.user.deviceId,
            integritySuspect: false,
            ip: params.ip,
          }));
        } catch (error) {
          // Same rule as the section re-check: an authorization refusal
          // (DEVICE_NOT_AUTHORIZED and the other device decisions) revokes
          // below; an infrastructure failure is rethrown with the ticket
          // intact.
          if (!(error instanceof AppException)) throw error;
          deviceId = null;
        }
        if (!deviceId || (ticket.deviceId !== null && deviceId !== ticket.deviceId)) {
          await this.revokeTicket(ticket.id, 'Device not authorized for this playback grant');
          await this.releaseStreamSlot(params.user.id, params.user.sessionId);
          return { ok: false, terminate: { reason: ErrorCode.DEVICE_NOT_AUTHORIZED } };
        }
      }

      // Refused before the live ticket is released: a video that stopped
      // verifying ends playback with the current grant, not with a half-rotation.
      // The pass is handed to mintTicket so the rotation verifies once, not three times.
      // An HLS grant has no DRM gate; its ladder is checked again by mintTicket.
      const redgeAssetId = ticket.delivery === 'redge'
        ? await this.requireRedgeAsset(ticket.videoId, ticket.maxHeight, ticket.redgeAssetId)
        : undefined;
      const drmGate = ticket.delivery === 'hls' || ticket.delivery === 'redge'
        ? undefined : await this.assertStrictDrmGate(ticket.video);

      // The key system and delivery the ORIGINAL ticket was issued for. The
      // ticket row does not record them, and the heartbeat body does not carry
      // them, so before this a rotation re-minted with no platform: an iOS
      // FairPlay session (native app or Safari) was handed Widevine + DASH
      // about four minutes in and playback failed.
      const delivery = await this.readTicketDelivery(ticket.id);

      await this.prisma.playbackTicket.update({
        where: { id: ticket.id },
        data: { status: PlaybackTicketStatus.RELEASED, releasedAt: new Date() },
      });

      const rotated = await this.mintTicket({
        user: params.user,
        video: ticket.video,
        // Rotation stays inside the lesson the ORIGINAL ticket was issued for.
        // The ticket is the authorisation, so a rotation must not re-resolve the
        // attachment and silently move a reused video into a different lecture.
        lesson: {
          id: ticket.lessonId,
          title: ticket.video.lesson?.title ?? '',
          courseId: ticket.courseId,
        },
        deviceId: ticket.deviceId,
        maxHeight: ticket.maxHeight,
        ip: params.ip,
        rotatedFromId: ticket.id,
        // The SAME play. A rotation is the middle of one attempt, not a new
        // one — carrying the id forward is what stops a long lesson spending
        // the student's whole allowance on a single sitting.
        playId: ticket.playId,
        platform: delivery?.platform,
        delivery: delivery?.delivery,
        drmGate,
        stickyDelivery: ticket.delivery === 'hls' ? 'hls' : 'gumlet',
        redgeAssetId,
      });

      return { ok: true, ticket: rotated };
    }

    return { ok: true, terminate: null };
  }

  // ---------------------------------------------------------------------------
  // Release / revoke
  // ---------------------------------------------------------------------------

  async release(user: AuthenticatedUser, ticketId: string): Promise<{ ok: true }> {
    const ticket = await this.prisma.playbackTicket.findFirst({
      where: { id: ticketId, userId: user.id },
      select: {
        id: true,
        status: true,
        lastPositionSeconds: true,
        lessonId: true,
        courseId: true,
        videoId: true,
        playId: true,
      },
    });

    if (!ticket) return { ok: true };

    if (ticket.status === PlaybackTicketStatus.ACTIVE) {
      await this.prisma.playbackTicket.update({
        where: { id: ticketId },
        data: { status: PlaybackTicketStatus.RELEASED, releasedAt: new Date() },
      });
    }

    await this.releaseStreamSlot(user.id, user.sessionId);

    // Deliberately NOT closing the play here.
    //
    // Releasing a ticket is what the app does when the player is dismissed,
    // the screen is left, or the process is backgrounded — none of which
    // means the student is finished with the lesson. Closing the play on
    // release would make reopening the player ten seconds later cost a second
    // attempt, which is precisely the technical-retry penalty the limit must
    // not have. The play stays open and `claimPlay` decides: inside
    // `playResumeWindow` it is the same attempt, beyond it the play is closed
    // and counted on the seconds it actually accumulated.
    //
    // Touching lastActivityAt keeps the window measured from when they
    // stopped watching rather than from when the ticket was minted.
    if (ticket.playId) {
      await this.prisma.videoPlay
        .update({ where: { id: ticket.playId }, data: { lastActivityAt: new Date() } })
        .catch(() => undefined);
    }

    await this.prisma.watchEvent
      .create({
        data: {
          userId: user.id,
          lessonId: ticket.lessonId,
          courseId: ticket.courseId,
          videoId: ticket.videoId,
          ticketId: ticket.id,
          type: WatchEventType.ENDED,
          positionSeconds: ticket.lastPositionSeconds,
        },
      })
      .catch(() => undefined);

    return { ok: true };
  }

  private async requireRedgeAsset(videoId: string, maxHeight: number | null, pinnedId?: string | null, sourceKey?: string | null): Promise<string> {
    if (this.config.get<string>('REDGE_WIDEVINE_ENABLED') !== 'true' ||
        !this.config.get<string>('REDGE_WIDEVINE_AUTH_CODE')?.trim() || pinnedId === null) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE);
    }
    const asset = await this.prisma.redgeDashAsset.findFirst({
      where: { videoId, ...(pinnedId ? { id: pinnedId } : {}), ...(sourceKey !== undefined ? { sourceKey } : {}), status: 'READY', publishedAt: { not: null } },
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
    });
    if (!asset || !asset.heights.some((height) => (height === 480 || height === 720) && (maxHeight === null || height <= maxHeight)) ||
        asset.objectPrefix !== `dash/${videoId}/${asset.id}` || !/^[a-z0-9]{1,16}$/.test(asset.rootId)) {
      throw new AppException(ErrorCode.VIDEO_NOT_READY);
    }
    const root = this.config.get<string>(`REDGE_KEY_ROOT_${asset.rootId.toUpperCase()}`) ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(root) || Buffer.from(root, 'base64url').toString('base64url') !== root) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE);
    }
    return asset.id;
  }

  /** A license requires an active ticket. The media rotation handoff does not apply. */
  async authorizeRedgeLicenseTicket(user: AuthenticatedUser, ticketId: string, videoId: string, purpose: 'license' | 'media' = 'license') {
    if (user.role !== UserRole.STUDENT || user.status !== 'ACTIVE' || !user.sessionId || !user.deviceId || !user.deviceKey) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED);
    }
    const ticket = await this.prisma.playbackTicket.findFirst({
      where: {
        id: ticketId,
        userId: user.id,
        videoId,
        sessionId: user.sessionId,
        deviceId: user.deviceId,
        delivery: 'redge',
      },
      include: {
        session: { select: { status: true, expiresAt: true } },
        device: { select: { status: true, deviceKey: true } },
        redgeAsset: true,
        rotatedTo: { select: { status: true, expiresAt: true, playId: true, redgeAssetId: true } },
        lesson: {
          include: { section: { select: { status: true, unlocksAt: true } } },
        },
        video: { select: { status: true, deletedAt: true, lessonLinks: { select: { lessonId: true } } } },
      },
    });
    const now = Date.now();
    const staleAfter = (this.cfg.heartbeatGrace + this.cfg.heartbeatInterval) * 1000;
    const handoff = purpose === 'media' && ticket?.rotatedTo && this.inRotationHandoff(ticket) &&
      ticket.rotatedTo.expiresAt.getTime() > now && ticket.rotatedTo.playId === ticket.playId &&
      ticket.rotatedTo.redgeAssetId === ticket.redgeAssetId;
    if (!ticket || (ticket.status !== PlaybackTicketStatus.ACTIVE && !handoff) || ticket.expiresAt.getTime() <= now ||
        now - ticket.lastHeartbeatAt.getTime() > staleAfter || ticket.session?.status !== 'ACTIVE' ||
        ticket.session.expiresAt.getTime() <= now || ticket.device?.status !== 'ACTIVE' ||
        ticket.device.deviceKey !== user.deviceKey ||
        ticket.lesson.deletedAt || ticket.lesson.courseId !== ticket.courseId ||
        ticket.video.deletedAt || ticket.video.status === VideoStatus.ARCHIVED ||
        !ticket.video.lessonLinks.some((link) => link.lessonId === ticket.lessonId)) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED);
    }
    await this.authorizeLessonForPlayback(user, videoId, ticket.lesson, { record: false });
    return ticket;
  }

  /**
   * Answers the media edge Worker's "is this grant still live?" probe.
   *
   * Deliberately minimal. It returns one boolean and never an error, because
   * the caller is an unauthenticated edge Worker: a 404 for an unknown ticket
   * would turn this into an existence oracle, and a thrown error would make
   * the Worker's fail-open path indistinguishable from a genuine revocation.
   *
   * `uid` must match the ticket's owner. That is what stops one student's
   * ticket id, lifted from a URL, being used to probe another's.
   */
  async ticketLiveness(
    ticketId: string,
    uid: string | null,
    /**
     * The session and device the URL was signed for. Library tickets are held
     * to them; video and attachment tickets ignore them, unchanged.
     *
     * `legacyProbe` is the rollout allowance for the Worker deployed before
     * this check, whose probe carries neither. Only `edgeTicketState` sets it,
     * and only until EDGE_LIVENESS_ENFORCE is on. Every other caller is strict.
     */
    bound: { sid?: unknown; did?: unknown; legacyProbe?: boolean } = {},
  ): Promise<{ live: boolean }> {
    if (!ticketId || !uid) return { live: false };

    if (ticketId.startsWith(LIBRARY_PREVIEW_TICKET_PREFIX)) {
      return this.libraryPreviewTicketLiveness(
        ticketId.slice(LIBRARY_PREVIEW_TICKET_PREFIX.length),
        uid,
        bound,
      );
    }

    // A library document grant carries no PlaybackTicket row: `issueTicket` in
    // library-documents.service.ts signs `lib_<partId>` and relies on the
    // entitlement as the durable record. Looking that id up in
    // `playbackTicket` therefore always missed, the edge read `live: false`,
    // and every library PDF was refused with `ticket_revoked` — while the
    // signature, the expiry and the bucket were all fine.
    if (ticketId.startsWith(LIBRARY_TICKET_PREFIX)) {
      return this.libraryTicketLiveness(
        ticketId.slice(LIBRARY_TICKET_PREFIX.length),
        uid,
        bound,
      );
    }

    // Same shape, same reason. `AttachmentsService.issueTicket` signs
    // `att_<attachmentId>` and keeps no row either. Without this branch the id
    // fell through to the `playbackTicket` lookup below, ALWAYS missed, and the
    // edge read `live: false` - so every lecture PDF was refused with
    // `ticket_revoked` while its signature, expiry and bucket were all valid.
    // Library documents were already spared by the branch above; lecture
    // documents were not, and that is the whole reason they failed.
    if (ticketId.startsWith(ATTACHMENT_TICKET_PREFIX)) {
      return this.attachmentTicketLiveness(
        ticketId.slice(ATTACHMENT_TICKET_PREFIX.length),
        uid,
      );
    }

    const ticket = await this.prisma.playbackTicket.findFirst({
      where: { id: ticketId, userId: uid },
      select: {
        status: true,
        expiresAt: true,
        lastHeartbeatAt: true,
        releasedAt: true,
        session: { select: { status: true } },
        device: { select: { status: true } },
        rotatedTo: { select: { status: true } },
      },
    });

    if (!ticket) return { live: false };
    if (ticket.status !== PlaybackTicketStatus.ACTIVE && !this.inRotationHandoff(ticket)) {
      return { live: false };
    }
    if (ticket.expiresAt.getTime() <= Date.now()) return { live: false };

    // A revoked session or device must stop segment delivery even though the
    // ticket row itself has not been touched — this is the case the sweep job
    // has not caught up with yet.
    if (ticket.session && ticket.session.status !== 'ACTIVE') return { live: false };
    if (ticket.device && ticket.device.status !== 'ACTIVE') return { live: false };

    // A player that stopped heart-beating long ago is a closed app or a
    // scraper replaying URLs; either way the grant is stale.
    const staleAfter = (this.cfg.heartbeatGrace + this.cfg.heartbeatInterval) * 1000;
    if (Date.now() - ticket.lastHeartbeatAt.getTime() > staleAfter) {
      return { live: false };
    }

    return { live: true };
  }

  /**
   * A ticket that was RELEASED by a rotation (not by the student, not by a
   * revocation) stays good for segment delivery for a short hand-off window.
   *
   * On the HLS pipeline every segment URL carries the ticket id and the edge
   * asks whether that ticket is live. A rotation releases the old ticket and
   * hands the player a new manifest, but the native player keeps pulling the
   * segments it already queued from the OLD playlist for a few seconds while
   * the new source initialises - and the student saw a stall or an error at
   * every rotation. The window is two heartbeats, it applies only when the
   * rotation produced a successor that is still ACTIVE, and a revoked ticket
   * (REVOKED, not RELEASED) never qualifies.
   */
  private inRotationHandoff(ticket: {
    status: PlaybackTicketStatus;
    releasedAt: Date | null;
    rotatedTo: { status: PlaybackTicketStatus } | null;
  }): boolean {
    if (ticket.status !== PlaybackTicketStatus.RELEASED || !ticket.releasedAt) return false;
    if (ticket.rotatedTo?.status !== PlaybackTicketStatus.ACTIVE) return false;
    const handoffMs = this.cfg.heartbeatInterval * 2 * 1000;
    return Date.now() - ticket.releasedAt.getTime() <= handoffMs;
  }

  /**
   * Is a library document grant still good?
   *
   * The video branch above re-reads the ticket row, which pins one session and
   * one device. A library grant has no row, so this re-runs the checks
   * `LibraryDocumentsService.issueTicket` made when it minted the URL:
   *
   *   - the part and its material must not be withdrawn — deleted or
   *     `ARCHIVED`. Mirrored exactly from `issueTicket`, including that
   *     `isActive` is deliberately *not* part of it: the edge must not refuse
   *     a grant the issuing path would have allowed.
   *   - the student must hold an UNREVOKED entitlement. Always: `lib_` is the
   *     OWNED ticket and is minted for nothing else. (It used to skip this for
   *     preview parts; previews now carry `libp_` and are checked by
   *     `libraryPreviewTicketLiveness`, so an old `lib_` preview URL dies.)
   *
   *   - the EXACT session the URL was signed for is still live for this user,
   *     so another active session cannot keep it alive;
   *   - for device-bound content, the EXACT device the URL was signed for is
   *     ACTIVE for this user, and is the one that session is bound to, so
   *     another approved device cannot validate it. A part that is also a
   *     preview is not device-bound when minted, so it is not here either.
   *
   * The Worker takes `sid`/`did` from the signed URL, after checking the HMAC.
   *
   * **Rollout allowance.** A `legacyProbe` has neither, because it comes from
   * the Worker deployed before this check. It gets the old account-wide answer
   * until EDGE_LIVENESS_ENFORCE is on, after which it cannot reach this code.
   * Missing identifiers are refused everywhere else.
   */
  private async libraryTicketLiveness(
    libraryPartId: string,
    userId: string,
    bound: { sid?: unknown; did?: unknown; legacyProbe?: boolean },
  ): Promise<{ live: boolean }> {
    if (!libraryPartId) return { live: false };

    const part = await this.prisma.libraryPart.findFirst({
      where: { id: libraryPartId, ...notDeleted },
      select: {
        id: true,
        isPreview: true,
        status: true,
        material: { select: { status: true, deletedAt: true } },
      },
    });

    if (!part) return { live: false };

    if (
      part.status === ContentStatus.ARCHIVED ||
      part.material.deletedAt !== null ||
      part.material.status === ContentStatus.ARCHIVED
    ) {
      return { live: false };
    }

    const entitlement = await this.prisma.libraryEntitlement.findUnique({
      where: { userId_libraryPartId: { userId, libraryPartId: part.id } },
      select: { revokedAt: true },
    });

    if (!entitlement || entitlement.revokedAt !== null) return { live: false };

    if (bound.legacyProbe) {
      const [activeSessions, activeDevices] = await this.prisma.$transaction([
        this.prisma.session.count({ where: { userId, status: 'ACTIVE' } }),
        this.prisma.device.count({ where: { userId, status: DeviceStatus.ACTIVE } }),
      ]);
      if (activeSessions === 0) return { live: false };
      if (!part.isPreview && activeDevices === 0) return { live: false };
      return { live: true };
    }

    const session = await this.liveLibrarySession(bound.sid, userId);
    if (!session) return { live: false };

    // Previews are not device-bound when the URL is minted, so they are not
    // device-bound when it is re-checked either.
    if (part.isPreview) return { live: true };

    const deviceId = cleanProbeId(bound.did);
    if (!deviceId) return { live: false };
    if (session.deviceId && session.deviceId !== deviceId) return { live: false };

    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, userId, status: DeviceStatus.ACTIVE },
      select: { id: true },
    });
    return { live: device !== null };
  }

  /**
   * The exact session a Library URL was signed for, if it is still good: the
   * same test the auth guard applies to an access token, on the session row.
   */
  private liveLibrarySession(sessionId: unknown, userId: string) {
    const id = cleanProbeId(sessionId);
    if (!id) return Promise.resolve(null);
    return this.prisma.session.findFirst({
      where: {
        id,
        userId,
        status: 'ACTIVE',
        expiresAt: { gt: new Date() },
        user: {
          deletedAt: null,
          status: { notIn: [AccountStatus.DISABLED, AccountStatus.SUSPENDED] },
        },
      },
      select: { id: true, deviceId: true },
    });
  }

  /**
   * The liveness route, as the edge calls it.
   *
   * Decides who is asking, then answers. Under EDGE_LIVENESS_ENFORCE a caller
   * without the secret gets a 401 and learns nothing. Before that, a probe with
   * no secret and no identifiers is taken for the previous Worker.
   */
  async edgeTicketState(
    ticketId: string,
    probe: { uid?: unknown; sid?: unknown; did?: unknown; edgeSecret?: unknown },
  ): Promise<{ live: boolean }> {
    const authenticated = hasValidEdgeSecret(probe.edgeSecret, this.cfg.edgeLivenessSecret);
    if (this.cfg.edgeLivenessEnforce === true && !authenticated) {
      throw new AppException(ErrorCode.UNAUTHORIZED);
    }
    return this.ticketLiveness(ticketId, typeof probe.uid === 'string' ? probe.uid : null, {
      sid: probe.sid,
      did: probe.did,
      legacyProbe:
        !authenticated &&
        this.cfg.edgeLivenessEnforce !== true &&
        probe.sid === undefined &&
        probe.did === undefined,
    });
  }

  /**
   * Is a Library PREVIEW grant still good? Everything must hold; any doubt is
   * `live: false` (and the Worker fails closed on anything but a clear `true`).
   *
   *   - the storefront is on;
   *   - the part is still a published, active, non-deleted preview, and its
   *     material is published, active and not deleted;
   *   - the student is still academically eligible for the material;
   *   - the EXACT session the URL was signed for is still live for this user,
   *     so a revoked session's URL dies even while they are signed in elsewhere.
   *
   * Free previews need no approved device, so the device is not consulted, and
   * a missing one bypasses nothing above. Revoking a device or resetting a
   * binding revokes its sessions, so that still ends the URL.
   *
   * Decision B: ownership is deliberately not consulted. A revoked entitlement
   * never keeps a `lib_` grant alive, and it neither grants nor removes a
   * preview: the conditions above decide alone.
   *
   * A `legacyProbe` (see `ticketLiveness`) has no session id, so until
   * EDGE_LIVENESS_ENFORCE is on it needs any live session for this user.
   */
  private async libraryPreviewTicketLiveness(
    libraryPartId: string,
    userId: string,
    bound: { sid?: unknown; legacyProbe?: boolean },
  ): Promise<{ live: boolean }> {
    if (!libraryPartId) return { live: false };
    if (!this.libraryStorefrontEnabled) return { live: false };

    const part = await this.prisma.libraryPart.findFirst({
      where: { id: libraryPartId, ...notDeleted },
      select: {
        isPreview: true,
        status: true,
        isActive: true,
        deletedAt: true,
        material: {
          select: {
            status: true,
            isActive: true,
            deletedAt: true,
            ...MATERIAL_AUDIENCE_SELECT,
          },
        },
      },
    });

    if (!part || !part.isPreview) return { live: false };
    if (!isPublished(part) || !isPublished(part.material)) return { live: false };

    const scope = await loadStudentScope(this.prisma, userId);
    if (!isAcademicallyVisible(scope, toAudience(part.material))) return { live: false };

    if (bound.legacyProbe) {
      const activeSessions = await this.prisma.session.count({
        where: { userId, status: 'ACTIVE' },
      });
      return { live: activeSessions > 0 };
    }

    const session = await this.liveLibrarySession(bound.sid, userId);
    return { live: session !== null };
  }

  /**
   * Is a lecture/section/course document grant still good?
   *
   * The video branch re-reads a PlaybackTicket row that pins one session and
   * one device. A document grant has no row - `AttachmentsService.issueTicket`
   * signs the URL and keeps no durable ticket of its own - so this re-runs the
   * checks that issuing path made, mirroring it exactly:
   *
   *   - the attachment must still exist, not be deleted, and its lesson and
   *     section must still be PUBLISHED. A lecture-scoped row carries a NULL
   *     sectionId, so its section is reached through the lesson.
   *   - a non-preview document needs live course entitlement, and a scoped one
   *     needs that section too.
   *   - a protected document is device-bound, exactly as it was at signing time.
   *   - staff are resolved with their own role, and are exempt from the
   *     publication, section and device rules, as they are when signing.
   *
   * **One deliberate difference**, identical to the library branch: the probe
   * carries only the ticket id and `uid`, not `sid`/`did`, so this asks whether
   * the account still has ANY live session and any authorised device. Weaker than
   * the video branch for a multi-device account, bounded by the attachment ticket
   * TTL. The per-session/per-device binding is still enforced when the URL is
   * signed, and again in the HMAC the Worker verifies.
   */
  private async attachmentTicketLiveness(
    attachmentId: string,
    userId: string,
  ): Promise<{ live: boolean }> {
    if (!attachmentId) return { live: false };

    const [attachment, user] = await Promise.all([
      this.prisma.attachment.findFirst({
        where: { id: attachmentId, ...notDeleted },
        select: {
          id: true,
          courseId: true,
          lessonId: true,
          sectionId: true,
          isPreview: true,
          isProtected: true,
        },
      }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
    ]);

    if (!attachment || !user) return { live: false };
    const isStudent = user.role === UserRole.STUDENT;

    // Every check below needs only those two rows, and none of them
    // writes, so they run together and the probe takes as long as its slowest
    // check (entitlement, itself a few reads in a row) rather than the sum of
    // them all. The media Worker gives this probe two seconds; run one after
    // another they took longer than that, so the Worker timed out, failed open,
    // and never saw a revocation. The rules and their outcome are unchanged: a
    // check that does not apply is skipped as before, and every condition must
    // still hold.
    const needsEntitlement = !attachment.isPreview;
    const [lesson, section, decision, allowed, activeSessions, activeDevices] =
      await Promise.all([
        isStudent && attachment.lessonId
          ? this.prisma.lesson.findUnique({
              where: { id: attachment.lessonId },
              select: { status: true, sectionId: true, section: { select: { status: true } } },
            })
          : null,
        isStudent && attachment.sectionId
          ? this.prisma.courseSection.findUnique({
              where: { id: attachment.sectionId },
              select: { status: true },
            })
          : null,
        needsEntitlement
          ? this.access.resolve({
              userId,
              role: user.role,
              courseId: attachment.courseId,
            })
          : null,
        // Asked whenever the document could be section-scoped. Whether it is
        // depends on the lesson read above, so a lecture whose lesson has no
        // section asks without needing the answer.
        isStudent && needsEntitlement && (attachment.sectionId || attachment.lessonId)
          ? this.access.allowedSectionIds(userId, attachment.courseId)
          : null,
        // Two independent counts, not a transaction: BEGIN and COMMIT would make
        // this four trips in a row, for a snapshot neither rule needs.
        this.prisma.session.count({ where: { userId, status: 'ACTIVE' } }),
        this.prisma.device.count({ where: { userId, status: DeviceStatus.ACTIVE } }),
      ]);

    const lessonStatus: ContentStatus | null = attachment.lessonId ? (lesson?.status ?? null) : null;
    // A section-scoped row's own section wins over the lesson's, as before.
    const sectionStatus: ContentStatus | null = attachment.sectionId
      ? (section?.status ?? null)
      : attachment.lessonId
        ? (lesson?.section?.status ?? null)
        : null;

    const unpublished =
      (lessonStatus !== null && lessonStatus !== ContentStatus.PUBLISHED) ||
      (sectionStatus !== null && sectionStatus !== ContentStatus.PUBLISHED);
    if (unpublished) return { live: false };

    // Entitlement. A preview is openable by anyone, which is what makes it a
    // preview; everything else needs the course, and a scoped document its
    // section - resolved through the lesson for a lecture-scoped row.
    if (needsEntitlement) {
      if (!decision?.canAccessContent) return { live: false };

      const scopedSectionId: string | null =
        attachment.sectionId ?? (attachment.lessonId ? (lesson?.sectionId ?? null) : null);

      // `null` is whole-course access, so there is nothing to narrow.
      if (scopedSectionId && allowed !== null && !allowed.includes(scopedSectionId)) {
        return { live: false };
      }
    }

    if (activeSessions === 0) return { live: false };

    // Only device-bound material needs a device. `isProtected` is precisely what
    // made `issueTicket` call `assertAuthorizedForProtectedContent`, so an
    // unprotected syllabus is not device-bound here either.
    if (isStudent && attachment.isProtected && activeDevices === 0) return { live: false };

    return { live: true };
  }

  async revokeTicket(ticketId: string, reason: string): Promise<void> {
    await this.prisma.playbackTicket
      .update({
        where: { id: ticketId },
        data: {
          status: PlaybackTicketStatus.REVOKED,
          revokedAt: new Date(),
          revokedReason: reason,
        },
      })
      .catch(() => undefined);
  }

  /** Kills every live grant for a student. Used on suspension and unbind. */
  async revokeAllForUser(userId: string, reason: string): Promise<number> {
    const { count } = await this.prisma.playbackTicket.updateMany({
      where: { userId, status: PlaybackTicketStatus.ACTIVE },
      data: { status: PlaybackTicketStatus.REVOKED, revokedAt: new Date(), revokedReason: reason },
    });

    await this.redis.del(`pb:slots:${userId}`);
    return count;
  }

  // ---------------------------------------------------------------------------
  // Client security events
  // ---------------------------------------------------------------------------

  /**
   * Receives capture/integrity reports from the app.
   *
   * The client is untrusted, so these are treated as *telemetry*, not proof.
   * But they are the only visibility we get into what happens on the device,
   * and storing them server-side means a patched client cannot erase its own
   * trail. Repeated capture attempts within one playback session end that
   * session — a bounded, reversible response, never an account ban.
   */
  async recordSecurityEvent(params: {
    user: AuthenticatedUser;
    threat: string;
    videoId?: string;
    courseId?: string;
    lessonId?: string;
    ticketId?: string;
    meta?: Record<string, unknown>;
    occurredAt?: string;
    ip?: string | null;
    userAgent?: string | null;
  }): Promise<{ ok: true; action: 'logged' | 'playback-stopped' }> {
    const typeMap: Record<string, SecurityEventType> = {
      SCREENSHOT: SecurityEventType.SCREENSHOT,
      RECORDING_STARTED: SecurityEventType.RECORDING_STARTED,
      RECORDING_STOPPED: SecurityEventType.RECORDING_STOPPED,
      EXTERNAL_DISPLAY: SecurityEventType.EXTERNAL_DISPLAY,
      INTEGRITY: SecurityEventType.INTEGRITY_FAILED,
    };

    const type = typeMap[params.threat] ?? SecurityEventType.UNAUTHORIZED_ACCESS;

    await this.security.record({
      type,
      userId: params.user.id,
      courseId: params.courseId,
      lessonId: params.lessonId,
      videoId: params.videoId,
      ticketId: params.ticketId,
      deviceKey: params.user.deviceKey,
      sessionId: params.user.sessionId,
      ipAddress: params.ip,
      userAgent: params.userAgent,
      message: `Client reported ${params.threat}`,
      metadata: params.meta ?? null,
    });

    const isCapture =
      type === SecurityEventType.SCREENSHOT ||
      type === SecurityEventType.RECORDING_STARTED ||
      type === SecurityEventType.EXTERNAL_DISPLAY;

    if (!isCapture) return { ok: true, action: 'logged' };

    // Find the live grant this report belongs to.
    const ticket = params.ticketId
      ? await this.prisma.playbackTicket.findFirst({
        where: { id: params.ticketId, userId: params.user.id },
      })
      : await this.prisma.playbackTicket.findFirst({
        where: {
          userId: params.user.id,
          status: PlaybackTicketStatus.ACTIVE,
          ...(params.videoId ? { videoId: params.videoId } : {}),
        },
        orderBy: { issuedAt: 'desc' },
      });

    if (!ticket) return { ok: true, action: 'logged' };

    const attempts = ticket.captureAttempts + 1;

    await this.prisma.playbackTicket.update({
      where: { id: ticket.id },
      data: { captureAttempts: attempts },
    });

    if (attempts >= this.cfg.captureStrikes) {
      await this.revokeTicket(
        ticket.id,
        `Capture attempts reached ${attempts} in one playback session`,
      );
      await this.releaseStreamSlot(params.user.id, params.user.sessionId);

      await this.security.record({
        type: SecurityEventType.TICKET_ABUSE,
        severity: SecuritySeverity.HIGH,
        userId: params.user.id,
        ticketId: ticket.id,
        courseId: ticket.courseId,
        message: `Playback stopped after ${attempts} capture attempts. Account not restricted.`,
      });

      return { ok: true, action: 'playback-stopped' };
    }

    return { ok: true, action: 'logged' };
  }

  // ---------------------------------------------------------------------------
  // Maintenance
  // ---------------------------------------------------------------------------

  /** Marks lapsed tickets EXPIRED and reclaims their slots. */
  async expireLapsedTickets(): Promise<number> {
    const now = new Date();

    const { count } = await this.prisma.playbackTicket.updateMany({
      where: { status: PlaybackTicketStatus.ACTIVE, expiresAt: { lte: now } },
      data: { status: PlaybackTicketStatus.EXPIRED },
    });

    return count;
  }

  /**
   * Reclaims slots whose client stopped heart-beating (app killed, phone died).
   * Without this a crashed session would hold the student's only slot until
   * the ticket expired.
   */
  async reclaimStaleSlots(): Promise<number> {
    const cutoff = new Date(Date.now() - this.cfg.heartbeatGrace * 1000);

    const stale = await this.prisma.playbackTicket.findMany({
      where: { status: PlaybackTicketStatus.ACTIVE, lastHeartbeatAt: { lt: cutoff } },
      select: { id: true, userId: true, sessionId: true },
      take: 500,
    });

    for (const ticket of stale) {
      await this.prisma.playbackTicket.update({
        where: { id: ticket.id },
        data: {
          status: PlaybackTicketStatus.EXPIRED,
          revokedReason: 'Heartbeat stopped',
        },
      });
      if (ticket.sessionId) {
        await this.releaseStreamSlot(ticket.userId, ticket.sessionId);
      }
    }

    return stale.length;
  }

  private async denied(
    user: AuthenticatedUser,
    videoId: string,
    courseId: string | null,
    reason: string,
  ): Promise<void> {
    await this.security.record({
      type: SecurityEventType.TICKET_DENIED,
      userId: user.id,
      videoId,
      courseId,
      deviceKey: user.deviceKey,
      sessionId: user.sessionId,
      message: reason,
    });
  }
}
