import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  ValidateIf,
  validateSync,
} from 'class-validator';

export enum NodeEnv {
  Development = 'development',
  Staging = 'staging',
  Production = 'production',
  Test = 'test',
}

const toBool = () =>
  Transform(({ value }) => value === true || value === 'true' || value === '1');

/**
 * Boot-time environment contract.
 *
 * The process refuses to start when this fails. That is deliberate: a backend
 * that silently boots with a missing signing secret or a default password is a
 * far worse outcome than a crash at deploy time.
 */
export class EnvironmentVariables {
  @IsEnum(NodeEnv)
  NODE_ENV: NodeEnv = NodeEnv.Development;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT = 3000;

  @IsString()
  API_PREFIX = 'api';

  @IsString()
  API_VERSION = '1';

  @IsString()
  PUBLIC_API_URL = 'http://localhost:3000';

  @IsString()
  CORS_ORIGINS = '';

  @toBool()
  @IsBoolean()
  TRUST_PROXY = false;

  /// How many proxy hops in front of the API append to X-Forwarded-For
  /// (Express `trust proxy` count). Only read when TRUST_PROXY is on.
  @Type(() => Number) @IsInt() @Min(1) @Max(10) TRUST_PROXY_HOPS = 1;

  /// Forwarding hops the platform itself appends, counted the way Express
  /// counts `trust proxy`, used ONLY to key the public image limiter on the
  /// address the edge observed. On Render that is 3 (Cloudflare's view of the
  /// client, Cloudflare's edge, Render's balancer); the diagnostic
  /// `GET /admin/diagnostics/client-ip` shows the chain. Unset, the limiter
  /// keys on `req.ip`.
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10) PUBLIC_ASSET_CLIENT_IP_HOPS?: number;

  /// Owner decision D6: shared with the student web server ONLY (server-side
  /// env there, never NEXT_PUBLIC_*). When the web server presents it, the
  /// browser address it forwards is believed. Unset = never believed.
  @IsOptional()
  @IsString()
  @MinLength(32)
  WEB_PROXY_SHARED_SECRET?: string;

  // --- database -------------------------------------------------------------
  @IsString()
  @MinLength(10)
  DATABASE_URL!: string;

  /// Migrations only — see the `directUrl` note in prisma/schema.prisma.
  ///
  /// Optional here on purpose: the API process itself never dials it, so a
  /// runtime-only deployment should not be forced to carry a credential it does
  /// not use. Prisma's CLI still requires it wherever migrations run.
  @IsOptional()
  @IsString()
  @MinLength(10)
  DIRECT_URL?: string;

  @IsOptional()
  @IsString()
  DATABASE_REPLICA_URL?: string;

  // --- redis ----------------------------------------------------------------
  @IsString()
  REDIS_URL = 'redis://localhost:6379';

  @IsString()
  REDIS_PREFIX = 'edu';

  // --- auth -----------------------------------------------------------------
  @IsString()
  @MinLength(32, { message: 'JWT_ACCESS_SECRET must be at least 32 characters' })
  JWT_ACCESS_SECRET!: string;

  @IsString()
  @MinLength(32, { message: 'JWT_REFRESH_SECRET must be at least 32 characters' })
  JWT_REFRESH_SECRET!: string;

  @IsString()
  @MinLength(32, { message: 'JWT_PLAYBACK_SECRET must be at least 32 characters' })
  JWT_PLAYBACK_SECRET!: string;

  @Type(() => Number) @IsInt() @Min(60) JWT_ACCESS_TTL = 900;
  @Type(() => Number) @IsInt() @Min(2592000) JWT_REFRESH_TTL = 2592000;
  @Type(() => Number) @IsInt() @Min(0) @Max(300) JWT_REFRESH_REUSE_GRACE_SECONDS = 30;
  /// Lets a student's native app enroll a device key at password sign-in. Only
  /// the exact value "true" turns it on. Turning it off strands nobody who has
  /// already enrolled. Turn it on only once no older server instance is running.
  @IsIn(['true', 'false']) REFRESH_RECOVERY_ENROLLMENT_ENABLED = 'false';
  @IsString() JWT_ISSUER = 'edu-platform';
  @IsString() JWT_AUDIENCE = 'edu-mobile';

  @Type(() => Number) @IsInt() @Min(8192) ARGON_MEMORY_COST = 19456;
  @Type(() => Number) @IsInt() @Min(1) ARGON_TIME_COST = 2;
  @Type(() => Number) @IsInt() @Min(1) ARGON_PARALLELISM = 1;

  // --- device binding -------------------------------------------------------
  @Type(() => Number) @IsInt() @Min(1) @Max(10) DEVICE_LIMIT_PER_STUDENT = 1;
  @toBool() @IsBoolean() DEVICE_AUTO_BIND_FIRST = true;
  @toBool() @IsBoolean() DEVICE_BLOCK_ON_INTEGRITY_FAILURE = true;

  // --- playback -------------------------------------------------------------
  @Type(() => Number) @IsInt() @Min(30) @Max(3600) PLAYBACK_TICKET_TTL = 300;
  @Type(() => Number) @IsInt() @Min(5) PLAYBACK_HEARTBEAT_INTERVAL = 30;
  @Type(() => Number) @IsInt() @Min(15) PLAYBACK_HEARTBEAT_GRACE = 90;
  @Type(() => Number) @IsInt() @Min(1) @Max(10) PLAYBACK_MAX_CONCURRENT_STREAMS = 1;
  @Type(() => Number) @IsInt() @Min(1) PLAYBACK_TICKETS_PER_HOUR = 60;
  @Type(() => Number) @IsInt() @Min(1) PLAYBACK_CAPTURE_STRIKES = 3;

  // Read by config/configuration.ts. All three are anti-abuse rules, so the
  // client is never trusted with them; they were previously undeclared, which
  // meant `num()` silently swallowed a malformed value and used the default.
  @Type(() => Number) @IsInt() @Min(1) @Max(100) PLAYBACK_MAX_PLAYS_PER_VIDEO = 3;
  @Type(() => Number) @IsInt() @Min(0) @Max(86400) PLAYBACK_MIN_COUNTED_PLAY_SECONDS = 30;
  @Type(() => Number) @IsInt() @Min(60) @Max(86400) PLAYBACK_PLAY_RESUME_WINDOW = 45 * 60;

  // --- storage --------------------------------------------------------------
  @IsOptional() @IsString() R2_ACCOUNT_ID?: string;
  @IsOptional() @IsString() R2_ACCESS_KEY_ID?: string;
  @IsOptional() @IsString() R2_SECRET_ACCESS_KEY?: string;
  @IsString() R2_BUCKET_MEDIA = 'edu-media-dev';
  @IsString() R2_BUCKET_UPLOADS = 'edu-uploads-dev';
  /** Separate store for Library documents — see storageConfig.buckets. */
  @IsOptional() @IsString() R2_BUCKET_LIBRARY?: string;
  @IsString() R2_REGION = 'auto';
  @IsOptional() @IsString() R2_ENDPOINT?: string;

  @IsOptional() @IsString() MEDIA_CDN_BASE_URL?: string;

  /**
   * Edge origin for PUBLIC images (thumbnails, covers, avatars), e.g. the media
   * gate Worker. Optional: unset, image URLs point at this API's own
   * `GET /assets/*` route, which is also the rollback.
   */
  @IsOptional() @IsString() PUBLIC_ASSET_BASE_URL?: string;

  // --- Cloudinary (course thumbnails) ---------------------------------------
  //
  // Course thumbnails are the one asset class that is public by design: they
  // appear on catalogue cards for signed-out visitors, so they want a plain
  // public https URL rather than the viewer-bound signed media above. They used
  // to live in R2, which cannot serve them — the media gate answers 403
  // `unsigned` to anything without a signature, and a signature means nothing
  // for a public image. Hence Cloudinary.
  //
  // All three are required together and optional as a set: absent, the
  // Cloudinary feature reports itself unconfigured and course thumbnails fall
  // back to R2 rather than crashing at boot. Never log the secret.
  @IsOptional() @IsString() CLOUDINARY_CLOUD_NAME?: string;
  @IsOptional() @IsString() CLOUDINARY_API_KEY?: string;
  @IsOptional() @IsString() CLOUDINARY_API_SECRET?: string;
  /**
   * Folder every course thumbnail is filed under. Defaults to
   * `courses`; changing it does not move assets already uploaded.
   */
  @IsOptional() @IsString() CLOUDINARY_COURSES_FOLDER = 'courses';

  /**
   * Serve media from this API instead of a CDN. See storageConfig.localOrigin.
   * Defaults on in non-production when no CDN is configured.
   */
  @toBool() @IsBoolean() @IsOptional() MEDIA_LOCAL_ORIGIN?: boolean;

  @IsString()
  @MinLength(32, { message: 'MEDIA_SIGNING_KEY must be at least 32 characters' })
  MEDIA_SIGNING_KEY!: string;

  // --- video processing -----------------------------------------------------
  @IsString() FFMPEG_PATH = 'ffmpeg';
  @IsString() FFPROBE_PATH = 'ffprobe';
  @IsString() TRANSCODE_WORK_DIR = '/tmp/edu-transcode';
  @IsString() TRANSCODE_LADDER = '480,720,1080';
  @Type(() => Number) @IsInt() @Min(2) @Max(20) HLS_SEGMENT_SECONDS = 6;
  @toBool() @IsBoolean() HLS_ENCRYPTION_ENABLED = true;
  /** ffmpeg thread cap for the mobile transcode; 0 = all cores. */
  @Type(() => Number) @IsInt() @Min(0) @Max(64) TRANSCODE_THREADS = 0;
  /** Mobile HLS jobs per worker process (1 = original behaviour). */
  @Type(() => Number) @IsInt() @Min(1) @Max(4) MOBILE_JOB_CONCURRENCY = 1;
  /** ffmpeg ladder encodes at once across every worker process. */
  @Type(() => Number) @IsInt() @Min(1) @Max(8) MOBILE_ENCODE_SLOTS = 1;
  /** In-process wait for a free encode slot before deferring the job. */
  @Type(() => Number) @IsInt() @Min(60) @Max(86400) MOBILE_ENCODE_SLOT_WAIT_SECONDS = 10800;
  @Type(() => Number) @IsInt() @Min(0) @Max(2000) TRANSCODE_MIN_FREE_GB = 25;
  @Type(() => Number) @IsInt() @Min(5) @Max(600) TRANSCODE_DISK_CHECK_SECONDS = 15;

  // --- Independent mobile pipeline --------------------------------------------
  @IsIn(['hls', 'gumlet']) MOBILE_VIDEO_DELIVERY = 'hls';
  @toBool() @IsBoolean() MOBILE_HLS_GUMLET_FALLBACK = true;
  @toBool() @IsBoolean() MOBILE_PIPELINE_ENABLED = true;
  /**
   * The "new video" notification, sent once per student when a lecture is
   * playable and published. OFF unless set to true, on the API and on the
   * worker: a host that was not told sends nothing.
   */
  @toBool() @IsBoolean() NEW_VIDEO_NOTIFICATIONS_ENABLED = false;
  /**
   * First native build (Android versionCode / iOS build number) whose app
   * plays the mobile HLS stream properly. When set, an older build of that
   * platform (or one that does not report its build) is served Gumlet even if
   * it declares `hls-aes128`, and is not told about a lecture that is playable
   * in the app alone. Unset = the declaration alone decides, as before.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(999_999_999) MOBILE_HLS_MIN_BUILD_ANDROID?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(999_999_999) MOBILE_HLS_MIN_BUILD_IOS?: number;
  /**
   * Background interval of the pipeline reconciler (seconds; default 600,
   * minimum 60, 0 disables it). It also scans at boot and every 30 s while a
   * delivery is known to have failed. See video-pipeline-reconciler.service.ts.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(86_400) VIDEO_PIPELINE_RECONCILE_SECONDS?: number;
  /**
   * Runs GumletStatusMonitor in this process (default false). It also needs
   * DRM verification, the Gumlet asset API and Redis to be configured here;
   * see gumlet-status-monitor.service.ts. Without it the web job polls Gumlet
   * itself, as before.
   */
  @toBool() @IsBoolean() @IsOptional() GUMLET_MONITOR_ENABLED?: boolean;

  /** Rollback only: allows NEW work to be sent to Gumlet. Off when unset. */
  @IsOptional() @IsIn(['true', 'false']) GUMLET_PROCESSING_ENABLED?: 'true' | 'false';

  // Redge switches stay opt-in and retain their literal string form.
  @IsOptional() @IsIn(['true', 'false']) REDGE_AUTO_PROCESS?: 'true' | 'false';
  @IsOptional() @IsString() REDGE_PRIVATE_AUTO_UPLOAD?: string;
  @IsOptional() @IsIn(['true', 'false']) REDGE_MANUAL_PROCESS?: 'true' | 'false';
  @IsOptional() @IsIn(['true', 'false']) REDGE_WIDEVINE_ENABLED?: 'true' | 'false';
  @IsOptional() @IsIn(['true', 'false']) REDGE_ROLLOUT_READY?: 'true' | 'false';
  @IsOptional() @IsIn(['true', 'false']) REDGE_EXCLUSIVE_NEW_UPLOADS?: 'true' | 'false';
  @IsOptional() @IsString() REDGE_ROLLOUT_VIDEO_IDS?: string;
  @IsOptional() @IsString() REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS?: string;
  @IsOptional() @IsString() REDGE_WIDEVINE_AUTH_CODE?: string;
  @IsOptional() @IsString() REDGE_KEY_ROOT_R1?: string;
  /** Root new Redge generations use (default r1). Its secret is REDGE_KEY_ROOT_<ID>. */
  @IsOptional() @Matches(/^[a-zA-Z0-9]{1,16}$/) REDGE_ACTIVE_KEY_ROOT_ID?: string;
  @IsOptional() @IsString() REDGE_KEY_CHECK_CHALLENGE?: string;
  @IsOptional() @IsString() REDGE_PACKAGER_PATH?: string;
  @IsOptional() @IsString() REDGE_LOCAL_REQUEST_BUDGET_DIR?: string;
  @IsOptional() @IsString() REDGE_LOCAL_REQUEST_LIMIT?: string;
  /**
   * Widevine licence lifetime in seconds (300-7200). Unset keeps the previous
   * behaviour: the licence ends with its playback ticket (at most 600 s).
   */
  @IsOptional() @Matches(/^\s*$|^(?:[3-9]\d{2}|[1-6]\d{3}|7[01]\d{2}|7200)$/, {
    message: 'REDGE_LICENSE_DURATION_SECONDS must be empty or an integer from 300 to 7200',
  })
  REDGE_LICENSE_DURATION_SECONDS?: string;
  /** Optional comma-separated user ids: limits REDGE_LICENSE_DURATION_SECONDS to those accounts. */
  @IsOptional() @IsString() REDGE_LICENSE_DURATION_USER_IDS?: string;
  /**
   * Longest gap between two monitor scans (seconds; default 600, minimum 60,
   * 0 turns the monitor off). See gumlet-status-monitor.service.ts.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(86_400) GUMLET_MONITOR_IDLE_SECONDS?: number;
  /**
   * How long a web job polls Gumlet after submitting (seconds). Unset/0 =
   * submit and release WHEN the monitor runs in this process, else the old
   * 20-minute polling. A positive value (max 1200) always polls: the
   * no-redeploy rollback switch.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1200) GUMLET_JOB_POLL_BUDGET_SECONDS?: number;
  /**
   * Which queues THIS worker process consumes, comma-separated
   * (`video-processing,mobile-video-processing,push-delivery,maintenance,analytics`).
   * Empty = all of them. Lets the CPU-bound mobile transcode run on its own host
   * while push and maintenance stay on a small always-on one.
   */
  @IsOptional() @IsString() WORKER_QUEUES?: string;

  /**
   * Bounded database behaviour, set on the laptop worker only (unset = the
   * previous unbounded behaviour, which the API keeps). See
   * src/database/bounded-operations.ts for what each one does and does not bound.
   */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1000) @Max(600_000) DATABASE_OPERATION_TIMEOUT_MS?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(120) DATABASE_CONNECT_TIMEOUT_SECONDS?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(3600) DATABASE_SOCKET_TIMEOUT_SECONDS?: number;

  @IsString()
  @MinLength(32, { message: 'HLS_KEY_ROOT must be at least 32 characters' })
  HLS_KEY_ROOT!: string;

  /** Key scheme for new mobile encodes: `v1` (default) or `v2`. See hls-keys.ts. */
  @IsOptional() @IsIn(['v1', 'v2']) HLS_KEY_VERSION?: 'v1' | 'v2';

  /** Root id new v2 encodes use; `r1` (default) is HLS_KEY_ROOT, others need HLS_KEY_ROOT_<ID>. */
  @IsOptional() @Matches(/^[a-z0-9]{1,16}$/i) HLS_KEY_ROOT_ID?: string;

  // --- Library ----------------------------------------------------------------
  /**
   * The Library storefront switch. Optional string, NOT `@IsBoolean`: an
   * invalid value must mean "storefront OFF" (configuration.ts
   * `parseStorefrontFlag`), never a refusal to boot. Only `true` turns it on.
   */
  @IsOptional() @IsString() LIBRARY_STOREFRONT_ENABLED?: string;

  // --- Post-upload PDF optimization ------------------------------------------
  /**
   * Optional string, fail-closed like the storefront switch: only `true`
   * enables it (document-optimization.constants.ts). Anything else is OFF,
   * never a boot failure. The tunables below are parsed with safe defaults in
   * the same file (an unparsable value falls back to the default), so they are
   * declared as optional strings too. Read from process.env directly because
   * the queue consumer is configured at module load, like RUN_WORKERS.
   */
  @IsOptional() @IsString() PDF_OPTIMIZATION_ENABLED?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_VIDEO_YIELD_SECONDS?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_MAX_VIDEO_YIELD_HOURS?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_STEP_TIMEOUT_SECONDS?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_MAX_BYTES?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_MAX_PAGES?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_MAX_RSS_MB?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_VALIDATOR_HEAP_MB?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_VALIDATOR_MAX_RSS_MB?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_ATTEMPTS?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_PENDING_REQUEUE_MINUTES?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_RUNNING_STALE_MINUTES?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_RECONCILE_MINUTES?: string;
  @IsOptional() @IsString() PDF_OPTIMIZATION_SCRATCH_DIR?: string;
  /** Set by the Docker image (/opt/pdfopt venv and /app/tools/pdf-optimizer). */
  @IsOptional() @IsString() PDF_OPTIMIZER_PYTHON?: string;
  @IsOptional() @IsString() PDF_OPTIMIZER_DIR?: string;

  // --- Media edge -------------------------------------------------------------
  /** Shared with the media Worker, as a Worker secret. Never in Git. */
  @ValidateIf((env: EnvironmentVariables) => Boolean(env.EDGE_LIVENESS_SECRET))
  @IsString()
  @MinLength(32, { message: 'EDGE_LIVENESS_SECRET must be at least 32 characters' })
  EDGE_LIVENESS_SECRET?: string;
  /** Only `true` enforces. Set after the Worker has the secret. */
  @IsOptional() @IsString() EDGE_LIVENESS_ENFORCE?: string;

  // --- DRM ------------------------------------------------------------------
  @toBool() @IsBoolean() DRM_ENABLED = false;
  @IsOptional() @IsString() DRM_WIDEVINE_LICENSE_URL?: string;
  @IsOptional() @IsString() DRM_FAIRPLAY_LICENSE_URL?: string;
  @IsOptional() @IsString() DRM_FAIRPLAY_CERT_URL?: string;
  @IsOptional() @IsString() DRM_PROVIDER_TOKEN?: string;
  @IsIn(['none', 'gumlet']) DRM_PROVIDER = 'none';

  // --- Gumlet DRM -----------------------------------------------------------
  // Required only when DRM_PROVIDER=gumlet. Names only here; values are supplied
  // by the operator and are never printed or returned to any client.
  @IsOptional() @IsString() GUMLET_API_KEY?: string;
  @IsOptional() @IsString() GUMLET_WORKSPACE_ID?: string;
  @IsOptional() @IsString() GUMLET_ORG_ID?: string;
  @IsOptional() @IsString() GUMLET_SIGN_SECRET?: string;
  /**
   * Lifetime, in seconds, of the R2 presigned URL handed to Gumlet as the
   * ingest input. Unset uses the 6-hour default; anything outside the floor
   * (1h) or ceiling (24h) is clamped. Widen this only for a reason - the wider
   * the window, the longer a leaked URL stays usable. See
   * `modules/videos/gumlet-ingest-url-ttl.ts`.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(3600)
  @Max(86400)
  GUMLET_INGEST_URL_TTL_SECONDS = 21600;
  /**
   * Shared secret for verifying Gumlet asset webhooks. Optional because the app
   * must boot without it, but when blank the webhook endpoint refuses every
   * event rather than trusting unsigned payloads.
   */
  @IsOptional() @IsString() GUMLET_WEBHOOK_SECRET?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(30)
  @Max(3600)
  GUMLET_TOKEN_LIFETIME_SECONDS = 300;
  /** TEMPORARY: serve a signed Gumlet embed URL to ticket requests that send `delivery: 'embed'`. */
  @toBool() @IsBoolean() GUMLET_WEB_EMBED_ENABLED = false;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(60)
  @Max(14400)
  GUMLET_EMBED_TOKEN_LIFETIME_SECONDS = 3600;
  /** Comma-separated renditions to request for ABR assets, e.g. 720p,1080p. */
  @IsOptional() @IsString() GUMLET_RESOLUTIONS?: string;

  /**
   * How long a DRM verification stays trusted, in seconds.
   *
   * Bounded so it cannot be set to 0 (which would mean "never trust a
   * verification" and break playback) or absurdly high (which would let a video
   * stay playable long after DRM stopped working at the provider).
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(300)
  @Max(604800)
  DRM_VERIFICATION_TTL_SECONDS = 21600;

  /**
   * How long past the TTL an earlier successful DRM proof is still honoured on
   * the playback path while Gumlet cannot be reached. Never applies after a
   * definitive failure or to a never-verified video. 0 disables the grace.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(604800)
  DRM_VERIFICATION_GRACE_SECONDS = 86400;

  /** In-process DRM re-verification sweep interval (Redis-locked). 0 disables the timer. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(86400)
  DRM_SWEEP_INTERVAL_SECONDS = 900;

  /// Owner decision D5: how often the API sweeps due account deletions
  /// (0 disables it on this process; values under 300 are raised to 300).
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(86400)
  ACCOUNT_DELETION_SWEEP_INTERVAL_SECONDS = 3600;

  /** Per-request timeout for Gumlet's asset API and manifest reads, in milliseconds. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(500)
  @Max(30000)
  GUMLET_HTTP_TIMEOUT_MS = 5000;

  // --- payments -------------------------------------------------------------
  // Owner decision (2026-10-30, Phase 6 §4.1): there are no online payments in
  // Student Center, on any platform. 'none' is the only accepted value — an
  // environment that sets paymob/stripe fails validation at boot instead of
  // silently re-enabling checkout. Reverting this is an owner decision, not a
  // deploy-time toggle. The PAYMOB_*/STRIPE_* variables below stay declared so
  // historical configuration documents remain parseable; they are inert.
  @IsIn(['none']) PAYMENT_PROVIDER = 'none';
  @IsString() PAYMENT_CURRENCY = 'EGP';
  @IsString() PAYMENT_RETURN_URL = 'eduplatform://payment/return';
  @IsOptional() @IsString() PAYMOB_API_KEY?: string;
  @IsOptional() @IsString() PAYMOB_INTEGRATION_ID?: string;
  @IsOptional() @IsString() PAYMOB_IFRAME_ID?: string;
  @IsOptional() @IsString() PAYMOB_HMAC_SECRET?: string;
  @IsOptional() @IsString() STRIPE_SECRET_KEY?: string;
  @IsOptional() @IsString() STRIPE_WEBHOOK_SECRET?: string;

  // --- push -----------------------------------------------------------------
  @IsString() PUSH_PROVIDER = 'expo';
  @IsOptional() @IsString() EXPO_ACCESS_TOKEN?: string;

  /**
   * Active push tokens kept per account.
   *
   * Registration is otherwise unbounded, and every send fans out over the whole
   * active set: a single account holding thousands of tokens turns one
   * announcement into thousands of Expo messages, paid for by us and capped by
   * Expo's own rate limit. One token per real handset is the honest number; the
   * slack covers a reinstall that has not yet reaped its predecessor.
   */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  PUSH_MAX_ACTIVE_TOKENS_PER_USER = 8;

  // --- throttling -----------------------------------------------------------
  @Type(() => Number) @IsInt() @Min(1) THROTTLE_TTL = 60;
  @Type(() => Number) @IsInt() @Min(1) THROTTLE_LIMIT = 120;
  @Type(() => Number) @IsInt() @Min(1) THROTTLE_AUTH_LIMIT = 10;

  // --- observability --------------------------------------------------------
  @IsString() LOG_LEVEL = 'info';
  @toBool() @IsBoolean() LOG_PRETTY = false;
  @IsOptional() @IsString() SENTRY_DSN?: string;

  // --- queue polling ---------------------------------------------------------
  //
  // Read from jobs/queue.tuning.ts at module scope, which is why they cannot
  // come from ConfigService. Each helper there falls back to a default on a
  // value it cannot parse, so before this existed `QUEUE_DRAIN_DELAY_SECONDS=30s`
  // became 30 and the operator learned nothing until the Redis request bill
  // proved the setting had been ignored. Declared here, it is a boot failure.
  @Type(() => Number) @IsInt() @Min(1) @Max(3600) QUEUE_DRAIN_DELAY_SECONDS = 30;
  @Type(() => Number) @IsInt() @Min(1) @Max(3600) QUEUE_STALLED_INTERVAL_SECONDS = 60;
  @Type(() => Number) @IsInt() @Min(1) @Max(3600) QUEUE_BACKGROUND_DRAIN_DELAY_SECONDS = 60;
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(86400)
  QUEUE_BACKGROUND_STALLED_INTERVAL_SECONDS = 300;

  // --- process topology -----------------------------------------------------
  //
  // Not operator knobs in the usual sense: worker.ts sets RUN_WORKERS itself
  // before the module graph loads, because jobs.module.ts reads it to decide
  // whether to register the BullMQ processors. Declared so that a stray value
  // from the hosting platform's environment cannot quietly register a second
  // set of processors on the API and double-execute jobs.
  @IsIn(['true', 'false'])
  RUN_WORKERS = 'false';

  /**
   * Build identity, reported (validated and shortened) in the worker heartbeat
   * and /meta/health/deep so a release can confirm API and worker run the same
   * commit. BUILD_COMMIT is baked into the Docker image; RENDER_GIT_COMMIT is
   * set by Render. Both optional: a missing value is reported as unknown.
   */
  @IsOptional() @IsString() BUILD_COMMIT?: string;
  @IsOptional() @IsString() RENDER_GIT_COMMIT?: string;

  /**
   * Swagger is off in production unless this is exactly 'true'. Left as a
   * string comparison in main.ts so the opt-in cannot be widened by a truthy
   * value like `1`.
   */
  @IsIn(['true', 'false'])
  ENABLE_SWAGGER = 'false';

  // --- maintenance schedules ------------------------------------------------
  @IsString()
  @Matches(/^\S+(\s+\S+){4,5}$/, {
    message:
      'ANNOUNCEMENT_SWEEP_CRON must be a 5- or 6-field cron expression, e.g. "* * * * *"',
  })
  ANNOUNCEMENT_SWEEP_CRON = '* * * * *';
}

/** Secrets that must never survive into a production deploy unchanged. */
const PLACEHOLDER_PATTERN = /CHANGE_ME|changeme|your[-_]?secret|placeholder/i;

/**
 * The API's public origin, as the outside world reaches it.
 *
 * It is baked into every playback URL (master/media playlists and the AES key
 * endpoint are served by this API). Left at its localhost default on a hosted
 * deploy, every ticket handed a phone a manifest URL pointing at the phone
 * itself. Render sets RENDER_EXTERNAL_URL on every web service, so that is
 * used when PUBLIC_API_URL is not set explicitly.
 */
export function resolvePublicApiUrl(raw: Record<string, unknown> = process.env): string {
  const explicit = typeof raw.PUBLIC_API_URL === 'string' ? raw.PUBLIC_API_URL.trim() : '';
  if (explicit) return explicit.replace(/\/+$/, '');
  const render = typeof raw.RENDER_EXTERNAL_URL === 'string' ? raw.RENDER_EXTERNAL_URL.trim() : '';
  if (render) return render.replace(/\/+$/, '');
  return 'http://localhost:3000';
}

export function validateEnv(raw: Record<string, unknown>): EnvironmentVariables {
  const config = plainToInstance(EnvironmentVariables, raw, {
    enableImplicitConversion: false,
    exposeDefaultValues: true,
  });

  const errors = validateSync(config, {
    skipMissingProperties: false,
    whitelist: false,
  });

  if (errors.length > 0) {
    const detail = errors
      .map((e) => `  • ${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${detail}`);
  }

  // A v2 encode records the root it used; a root id that is not configured
  // would write keys no API instance can serve, so it must refuse to boot.
  // Extra roots are HLS_KEY_ROOT_<ID> (raw env: not declared fields).
  {
    const rootId = (config.HLS_KEY_ROOT_ID ?? 'r1').toLowerCase();
    const extra = raw[`HLS_KEY_ROOT_${rootId.toUpperCase()}`];
    if (rootId !== 'r1' && (typeof extra !== 'string' || extra.length < 32)) {
      throw new Error(`HLS_KEY_ROOT_ID=${rootId} requires HLS_KEY_ROOT_${rootId.toUpperCase()} (at least 32 characters).`);
    }
  }

  // New Redge generations are packaged under the active root. A worker or API
  // without that root's secret would package or license keys nobody can serve,
  // so it must refuse to boot. Other roots stay readable for older generations.
  {
    const active = (config.REDGE_ACTIVE_KEY_ROOT_ID ?? 'r1').toLowerCase();
    const secret = raw[`REDGE_KEY_ROOT_${active.toUpperCase()}`];
    const valid = typeof secret === 'string' && Buffer.from(secret, 'base64url').length === 32 &&
      Buffer.from(secret, 'base64url').toString('base64url') === secret;
    if (active !== 'r1' && !valid) {
      throw new Error(`REDGE_ACTIVE_KEY_ROOT_ID=${active} requires REDGE_KEY_ROOT_${active.toUpperCase()} (32 random bytes, base64url).`);
    }
  }

  // Enforcing with nothing to compare against would refuse every Worker probe.
  if (config.EDGE_LIVENESS_ENFORCE === 'true' && !config.EDGE_LIVENESS_SECRET) {
    throw new Error('EDGE_LIVENESS_ENFORCE=true requires EDGE_LIVENESS_SECRET.');
  }

  // A resume window at or below the ticket lifetime defeats the setting's only
  // purpose: the ticket would expire before the window that exists to absorb
  // that expiry, so a student who reads past the TTL starts a second play and
  // loses one of their three attempts to a technical failure.
  if (config.PLAYBACK_PLAY_RESUME_WINDOW <= config.PLAYBACK_TICKET_TTL) {
    throw new Error(
      `PLAYBACK_PLAY_RESUME_WINDOW (${config.PLAYBACK_PLAY_RESUME_WINDOW}s) must be greater than ` +
        `PLAYBACK_TICKET_TTL (${config.PLAYBACK_TICKET_TTL}s), otherwise a ticket expiring ` +
        'mid-lesson costs the student one of their counted plays.',
    );
  }

  if (config.NODE_ENV === NodeEnv.Production) {
    const guarded: (keyof EnvironmentVariables)[] = [
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'JWT_PLAYBACK_SECRET',
      'MEDIA_SIGNING_KEY',
      'HLS_KEY_ROOT',
    ];

    const offenders = guarded.filter((key) =>
      PLACEHOLDER_PATTERN.test(String(config[key] ?? '')),
    );
    if (offenders.length > 0) {
      throw new Error(
        `Refusing to start in production with placeholder secrets: ${offenders.join(', ')}. ` +
          'Generate real values with `openssl rand -base64 48`.',
      );
    }

    // Three distinct signing domains. Reusing one secret means a leaked
    // playback grant could be replayed as an access token.
    const secrets = new Set([
      config.JWT_ACCESS_SECRET,
      config.JWT_REFRESH_SECRET,
      config.JWT_PLAYBACK_SECRET,
    ]);
    if (secrets.size !== 3) {
      throw new Error(
        'JWT_ACCESS_SECRET, JWT_REFRESH_SECRET and JWT_PLAYBACK_SECRET must all differ.',
      );
    }

    if (!config.CORS_ORIGINS || config.CORS_ORIGINS.trim() === '*') {
      throw new Error('CORS_ORIGINS must be an explicit allow-list in production.');
    }

    if (!config.R2_ACCESS_KEY_ID || !config.R2_SECRET_ACCESS_KEY) {
      throw new Error('R2 credentials are required in production.');
    }

    // Media must go through the edge in production. Node proxying video bytes
    // competes with request handling and gets no edge caching, and a
    // deployment that ends up there by accident degrades quietly rather than
    // loudly — so it is refused at boot instead.
    if (!config.MEDIA_CDN_BASE_URL) {
      throw new Error(
        'MEDIA_CDN_BASE_URL is required in production: signed media URLs must be ' +
          'verified at the edge. See docs/MANUAL_STEPS.md step 8.',
      );
    }
    if (config.PUBLIC_ASSET_BASE_URL && !/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(config.PUBLIC_ASSET_BASE_URL.trim())) {
      throw new Error(
        'PUBLIC_ASSET_BASE_URL must be an https URL without a query or fragment ' +
          '(e.g. https://edu-media-gate.example.workers.dev), or unset.',
      );
    }
    if (!raw.R2_BUCKET_LIBRARY) {
      console.error(
        '[config] R2_BUCKET_LIBRARY is not set: Library documents fall back into the uploads ' +
          'bucket, while the media Worker reads library/ keys from its LIBRARY binding ' +
          '(edu-library) — uploaded PDFs will not open. Set R2_BUCKET_LIBRARY=edu-library.',
      );
    }

    // Cloudinary is all-or-nothing: a partial set would produce an upload that
    // appears to succeed and a delivery URL that 404s, which is exactly the
    // "broken image" this move is meant to end. Refused at boot, and named
    // without echoing any value.
    const cloudinaryKeys = [
      'CLOUDINARY_CLOUD_NAME',
      'CLOUDINARY_API_KEY',
      'CLOUDINARY_API_SECRET',
    ] as const;
    const cloudinarySet = cloudinaryKeys.filter((key) => Boolean(raw[key]));
    if (cloudinarySet.length > 0 && cloudinarySet.length < cloudinaryKeys.length) {
      const missing = cloudinaryKeys.filter((key) => !raw[key]);
      throw new Error(
        `Cloudinary is configured but incomplete: ${missing.join(', ')} missing. ` +
          'Set all three or none.',
      );
    }
    if (cloudinarySet.length === 0) {
      console.error(
        '[config] Cloudinary is not configured: course thumbnails fall back to R2, whose media ' +
          'gate rejects unsigned requests with 403, so those images will not display. Set ' +
          'CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.',
      );
    }

    const publicUrl = resolvePublicApiUrl(raw);
    if (!/^https:\/\//i.test(publicUrl) || /localhost|127\.0\.0\.1|10\.0\.2\.2/i.test(publicUrl)) {
      // Logged, not thrown: the same production-mode .env is also used to run
      // the API on a developer machine, where localhost is the right answer.
      // On a hosted deploy it means no phone can open any video.
      console.error(
        `[config] PUBLIC_API_URL resolves to "${publicUrl}". Protected playback will not work ` +
          'from a phone until it is the API\'s public https origin (e.g. ' +
          'https://student-backend-814y.onrender.com) — manifest and AES-key URLs are built from it.',
      );
    }
    // Logged, not thrown: this is the normal state during the rollout, and it
    // must stay visible until the rollout finishes.
    if (config.EDGE_LIVENESS_ENFORCE !== 'true') {
      console.error(
        '[config] EDGE_LIVENESS_ENFORCE is not on: the ticket liveness route still answers ' +
          'unauthenticated callers and still accepts Library probes without a session id. ' +
          'Finish the rollout in docs/runbooks/library-academic-scope-migration.md.',
      );
    }
    if (config.MEDIA_LOCAL_ORIGIN) {
      throw new Error(
        'MEDIA_LOCAL_ORIGIN must not be enabled in production — it proxies video ' +
          'through the API process. Use the Cloudflare Worker instead.',
      );
    }
  }

  return config;
}
