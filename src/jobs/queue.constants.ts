import type { NotificationKind } from '@prisma/client';

/**
 * Queue registry.
 *
 * Separate queues rather than one with job names, because they have very
 * different shapes: transcoding is long, CPU-bound and low-volume (one worker
 * per box), push is short, IO-bound and bursty (high concurrency). Sharing a
 * queue would let a 40-minute transcode starve notification delivery.
 */
export const QUEUE_NAMES = {
  video: 'video-processing',
  /**
   * The independent mobile pipeline (ffmpeg → AES-128 HLS → R2). Its own queue
   * because one encode holds a worker for most of an hour on a small host, and
   * that must never delay a Gumlet ingest, an announcement or a push.
   */
  mobileVideo: 'mobile-video-processing',
  redgeVideo: 'redge-video-processing',
  push: 'push-delivery',
  maintenance: 'maintenance',
  analytics: 'analytics',
  /**
   * Post-upload PDF optimization (heavy 600 dpi scans -> 300 dpi). Its own
   * queue so a long document never delays a video encode or a push, and so it
   * can be left out of a worker with WORKER_QUEUES. Consumed only when
   * PDF_OPTIMIZATION_ENABLED=true.
   */
  documentOptimization: 'document-optimization',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

// ---------------------------------------------------------------------------
// Video processing
// ---------------------------------------------------------------------------

export interface TranscodeJobData {
  videoId: string;
  sourceKey: string;
  /**
   * The lecture the file was UPLOADED to. Nullable because a reused asset can
   * outlive that lecture, in which case the row's owner is gone and there is no
   * single lecture the job "belongs" to.
   *
   * It is deliberately NOT an "attach to this lecture" instruction: the job is
   * keyed by `videoId`, and processing must never create or move an attachment.
   * Reuse enqueues nothing at all.
   */
  lessonId: string | null;
  courseId: string;
  /** Requested ladder; renditions above the source height are skipped. */
  ladder: number[];
  encrypt: boolean;
  requestedById?: string;
}

export const VIDEO_JOBS = {
  transcode: 'transcode',
  cleanup: 'cleanup-source',
} as const;

// ---------------------------------------------------------------------------
// Independent mobile pipeline
// ---------------------------------------------------------------------------

export const MOBILE_VIDEO_JOBS = {
  /** Source on R2 → ffmpeg ladder → AES-128 HLS on R2 → `mobileStatus = READY`. */
  transcode: 'mobile-hls',
} as const;

export interface MobileTranscodeJobData {
  videoId: string;
  /** The exact source object this job is for; a changed source makes it stale. */
  sourceKey: string;
  ladder: number[];
  encrypt: boolean;
  /**
   * The row's duration when known (Gumlet or a previous probe). Only used to
   * size the scratch-space preflight before the source is downloaded.
   */
  durationSeconds?: number;
  /** Why it was queued, for the log and the dashboard. */
  trigger: 'upload' | 'migration' | 'retry' | 'recovery';
  requestedById?: string;
}

/**
 * BullMQ priority of a mobile job by trigger. BullMQ 5 takes the plain wait
 * list (no priority) before the prioritized set, so `upload` and staff `retry`
 * jobs always run before historical `recovery` and `migration` work. Higher
 * number = later. See MobileEncodeScheduler for the cross-queue half.
 */
export const MOBILE_JOB_PRIORITY: Record<MobileTranscodeJobData['trigger'], number | undefined> = {
  upload: undefined,
  retry: undefined,
  recovery: 5,
  migration: 10,
};

/**
 * Attempts of one mobile job. A failed encode is retried once by the queue;
 * after that the video is FAILED and needs an explicit retry, because a source
 * that fails twice is usually a source that cannot be encoded.
 */
export const MOBILE_JOB_ATTEMPTS = 2;

/** Historical mobile work: yields to new uploads waiting in the original queue. */
export function isHistoricalMobileJob(trigger: MobileTranscodeJobData['trigger'] | undefined): boolean {
  return trigger === 'migration' || trigger === 'recovery';
}

// ---------------------------------------------------------------------------
// Push delivery
// ---------------------------------------------------------------------------

export type PushJobData =
  | {
      type: 'single';
      userId: string;
      notificationId: string;
      kind: NotificationKind;
    }
  | {
      type: 'bulk';
      userIds: string[];
      kind: NotificationKind;
      title: string;
      titleAr?: string;
      body: string;
      bodyAr?: string;
      route?: string | null;
    };

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

export const MAINTENANCE_JOBS = {
  expireEnrollments: 'expire-enrollments',
  expireCodes: 'expire-codes',
  expireTickets: 'expire-playback-tickets',
  reclaimStreamSlots: 'reclaim-stream-slots',
  pruneSessions: 'prune-sessions',
  pruneIdempotency: 'prune-idempotency',
  courseExpiryReminders: 'course-expiry-reminders',
  dispatchAnnouncements: 'dispatch-announcements',
  recoverStrandedVideos: 'recover-stranded-videos',
  /**
   * Re-checks DRM proof before the verification TTL can lapse.
   *
   * Without this, `DrmVerificationService.evaluate()` starts returning
   * VERIFICATION_STALE exactly `DRM_VERIFICATION_TTL_SECONDS` after the last
   * successful check and every lesson stops playing, with no operator action
   * anywhere to explain it. The refresh must go through the real verifier, so
   * this job re-verifies against the provider rather than extending a timestamp.
   */
  refreshDrmVerification: 'refresh-drm-verification',
} as const;

export interface MaintenanceJobData {
  triggeredBy?: 'schedule' | 'manual';
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

export const ANALYTICS_JOBS = {
  rollupDaily: 'rollup-daily-course-stats',
} as const;

export interface AnalyticsJobData {
  /** ISO date (YYYY-MM-DD). Defaults to yesterday. */
  day?: string;
}

/** Shared default options — every queue gets bounded retention. */
export const DEFAULT_JOB_OPTIONS = {
  removeOnComplete: { age: 3600, count: 500 },
  removeOnFail: { age: 24 * 3600, count: 1000 },
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 5000 },
};
