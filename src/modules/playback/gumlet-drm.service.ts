import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes } from 'node:crypto';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import { assertGumletProcessingEnabled } from '../../config/gumlet-processing';
import type { VideoConfig } from '../../config/configuration';
import {
  normalizeProviderDurationSeconds,
  positiveIntOrNull,
  positiveNumberOrNull,
} from '../videos/provider-duration.util';

/**
 * Gumlet DRM: license URL signing and asset lifecycle.
 *
 * SECURITY CONTRACT
 *
 *   * This service is the ONLY place the Gumlet sign secret is used. It lives
 *     on the server, is never logged, never returned in a response, and never
 *     placed in a client bundle (the frontend only ever receives the final
 *     short-lived license URL produced by `signLicenseUrl`).
 *   * Every method FAILS CLOSED. Missing configuration or missing asset metadata
 *     produces a 503-style error rather than silently falling back to
 *     unprotected playback. A Gumlet-backed video must never degrade into a
 *     plain HLS stream by accident.
 *
 * WHAT `hardware_secure` ACTUALLY DOES
 *
 *   Per Gumlet's own documentation it gates the SD stream and audio behind
 *   hardware decode. HD/UHD renditions always require hardware decode
 *   regardless of the flag, and because this platform requests >=720p renditions
 *   from Gumlet, HD/UHD mandates Widevine L1 by construction.
 *
 *   This is NOT proof that the client achieved L1. It only constrains what the
 *   server is willing to issue and which renditions exist. The negotiated
 *   security level is not observable from a browser EME surface.
 *
 * WHAT THE WEAPONIZED FALLBACK WOULD LOOK LIKE
 *
 *   `['SW_SECURE_CRYPTO']` in a robustness list silently accepts software
 *   (L3) DRM. The default shipped here is `['HW_SECURE_ALL']` with no
 *   fallback, and `gumletDocDemo` exists only to document the weaker shape.
 */
export interface GumletLicenseBundle {
  licenseUrl: string;
  certificateUrl: string | null;
  manifestUrl: string | null;
  expires: number;
  expiresIso: string;
  /**
   * The exact string that was HMAC'd. Contains no secret - it is the asset
   * path, the expiry, and the hardware_secure flag. Returned for diagnostics
   * and for the asset "JSON Response" panel, and asserted by the signing tests.
   */
  signedString: string;
  hardwareSecure: boolean;
  videoRobustness: string[];
  audioRobustness: string[];
}

export interface GumletAssetStatus {
  assetId: string;
  status: string;
  progress: number;
  playbackUrl: string | null;
  dashPlaybackUrl: string | null;
  error: string | null;

  /// Source-asset metadata reported by the provider under `input`.
  ///
  /// These are NULL, not 0, when the provider has not reported them yet, because
  /// "not measured yet" and "measured as zero" are different facts and only one
  /// of them may be persisted as a duration.
  ///
  /// UNITS: `durationSeconds` is SECONDS. Gumlet reports `input.duration` as a
  /// float number of seconds (e.g. 183.088), which matches `Video.durationSeconds`
  /// 1:1 - so this is a round(), never a /1000. (The only millisecond fields in
  /// the payload are `created_at` / `updated_at`.)
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;

  /// DRM systems the asset was CREATED with, as recorded by the provider under
  /// `input.transformations.drm.type` (e.g. "widevine,fairplay" -> ['widevine',
  /// 'fairplay']). This is the provider's own record of the DRM request; it is
  /// still not proof of encryption - the CENC manifest check is.
  ///
  /// NULL when the provider did not report the field at all (unknown), [] when
  /// it reported no DRM system.
  drmSystems: string[] | null;

  /**
   * The provider's own error CODE, when it gave one (e.g. `ERR_ASSET_NOT_FOUND`).
   *
   * Optional because a provider is free to answer with only a message, and
   * because the code is what makes a failure CLASSIFIABLE rather than merely
   * quotable. A quota rejection and an unreachable input read almost the same
   * in prose and are completely different in remedy, and the code is the part
   * that tells them apart.
   */
  errorCode?: string | null;
}

/**
 * The account's current allowance, as the provider reports it.
 *
 * UNITS - this is the part that has bitten before, so it is stated explicitly.
 *
 * `GET /v1/org/data` reports `plan_data.video.quota.storage` and
 * `plan_data.video.usage.storage` in SECONDS, while the same account's
 * dashboard shows the same number in MINUTES (`storage_data_unit: "min"`).
 * The API value is the authoritative one and is 60x the dashboard figure: a
 * Business plan reads as 15000 minutes in the dashboard and 900000 here, and
 * the Free plan read as 60 minutes and 3600. Everything below is therefore in
 * seconds, and nothing in this project converts it.
 *
 * `storageDataUnit` is carried through only so a reader can see what the
 * provider says it is - it is NOT the unit these numbers are in.
 */
export interface GumletAccountQuota {
  /** The plan id, e.g. `businessVideoMay26`. */
  plan: string | null;
  /** The plan's display name, e.g. `Business`. */
  planDisplayName: string | null;
  /** Total storage allowance, in seconds. */
  storageQuotaSeconds: number | null;
  /** Storage already used, in seconds. */
  storageUsageSeconds: number | null;
  /** Bandwidth allowance, in the provider's own unit. */
  bandwidthQuota: number | null;
  /** The longest single source the provider will ingest, in seconds. */
  maxProcessingDurationSeconds: number | null;
  /** The unit the provider's dashboard renders these in. Not the API's unit. */
  storageDataUnit: string | null;
}

/**
 * A failed call to Gumlet, classified.
 *
 * `transient` is true when the failure says nothing about the asset itself -
 * a timeout, a dropped connection, a 5xx, a 429, or credentials rejected by
 * the API (401/403, an operator problem). Verification must NOT erase an
 * earlier proof because of one of these. It is false when Gumlet answered
 * definitively that the asset does not exist (404/410).
 */
export class GumletRequestError extends AppException {
  constructor(
    message: string,
    readonly transient: boolean,
    readonly httpStatus: number | null,
  ) {
    super(ErrorCode.VIDEO_UNAVAILABLE, { message });
  }
}

/** How long asset creation may take before its outcome is declared unknown. */
export const GUMLET_CREATE_TIMEOUT_MS = 30_000;

/** Connection failures that prove the create request was never sent. */
const GUMLET_NOT_SENT_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

/**
 * Asset creation got no answer (timeout or network error after the request
 * may have been sent). Gumlet may or may not have created the asset.
 *
 * The CREATE is never simply repeated. The ingest keeps its creation claim on
 * the row, and the next attempt first looks the asset up by its tag
 * (`GumletIngestService.adopt`): a found asset is recorded, and a new one is
 * only created once the claim has gone stale with nothing found.
 */
export class GumletCreationOutcomeUnknownError extends Error {
  override readonly name = 'GumletCreationOutcomeUnknownError';
  constructor(
    readonly tags: string[],
    readonly reason: string,
  ) {
    super(
      `Gumlet asset creation got no answer (${reason}); an asset may exist under tag ` +
        `${tags.join(', ') || '(none)'}. The next attempt looks it up by tag before creating anything.`,
    );
  }
}

/**
 * The tag every asset this platform creates carries: `edu-video:<videoId>`.
 *
 * GUMLET NORMALISES IT. Observed on 2026-11-20: an asset created with
 * `edu-video:cmwp0i2sx…` is stored and listed as `edu-videocmwp0i2sx…` (the
 * colon is dropped), and `GET …/list/<workspace>?tag=edu-video:<id>` returns
 * nothing while `?tag=edu-video<id>` returns the asset. So the tag is SENT in
 * its readable form and always COMPARED and QUERIED in its normalised form.
 */
export function gumletVideoTag(videoId: string): string {
  return `edu-video:${videoId}`;
}

/** The form Gumlet stores and filters by (no ':'). */
export function normalizeGumletTag(tag: string): string {
  return tag.replace(/:/g, '').trim();
}

/**
 * One asset from a list-by-tag lookup, reduced to what an ADOPTION decision
 * needs. The source URL is never kept: only the object path it points at,
 * which is what proves the asset was made from this video's stored file.
 */
export interface GumletAssetCandidate {
  assetId: string;
  status: string;
  tags: string[];
  workspaceId: string | null;
  /** Decoded object path of the source URL Gumlet fetched (no host, no query). */
  sourceObjectPath: string | null;
  sizeBytes: number | null;
  drmSystems: string[] | null;
  createdAtMs: number | null;
}

/** Above this many assets for ONE video tag, something is badly wrong. */
export const GUMLET_TAG_LOOKUP_MAX = 20;

/** True for HTTP statuses that describe the provider, not the asset. */
export function isTransientHttpStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Parses Gumlet's `input.transformations.drm` into lower-case system names. */
export function parseGumletDrmSystems(drm: unknown): string[] | null {
  if (drm === undefined || drm === null) return null;
  if (typeof drm !== 'object') return [];
  const type = (drm as { type?: unknown }).type;
  if (typeof type !== 'string') return [];
  return type
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

/** Reduces one listed asset to an adoption candidate. Never keeps the URL. */
export function toCandidate(raw: unknown): GumletAssetCandidate {
  const a = (raw ?? {}) as {
    asset_id?: unknown;
    status?: unknown;
    tag?: unknown;
    workspace_id?: unknown;
    collection_id?: unknown;
    created_at?: unknown;
    input?: { source_url?: unknown; size?: unknown; transformations?: { drm?: unknown } };
  };
  let sourceObjectPath: string | null = null;
  if (typeof a.input?.source_url === 'string') {
    try {
      sourceObjectPath = decodeURIComponent(new URL(a.input.source_url).pathname).replace(/^\/+/, '') || null;
    } catch {
      sourceObjectPath = null;
    }
  }
  const workspace =
    typeof a.workspace_id === 'string' ? a.workspace_id : typeof a.collection_id === 'string' ? a.collection_id : null;
  return {
    assetId: typeof a.asset_id === 'string' ? a.asset_id : '',
    status: typeof a.status === 'string' ? a.status : 'unknown',
    tags: Array.isArray(a.tag) ? a.tag.filter((t): t is string => typeof t === 'string') : [],
    workspaceId: workspace,
    sourceObjectPath,
    sizeBytes: typeof a.input?.size === 'number' && Number.isFinite(a.input.size) ? a.input.size : null,
    drmSystems: a.input?.transformations ? parseGumletDrmSystems(a.input.transformations.drm) : null,
    createdAtMs: typeof a.created_at === 'number' && Number.isFinite(a.created_at) ? a.created_at : null,
  };
}

const WIDEVINE_LICENSE_BASE = 'https://widevine.gumlet.com/licence';
const FAIRPLAY_LICENSE_BASE = 'https://fairplay.gumlet.com/licence';
const FAIRPLAY_CERT_BASE = 'https://fairplay.gumlet.com/certificate';
const GUMLET_EMBED_BASE = 'https://play.gumlet.io/embed';

@Injectable()
export class GumletDrmService {
  private readonly logger = new Logger(GumletDrmService.name);
  private readonly cfg: VideoConfig['drm']['gumlet'];

  constructor(private readonly config: ConfigService) {
    const videoCfg = this.config.getOrThrow<VideoConfig>('video');
    this.cfg = videoCfg.drm.gumlet;
  }

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  /**
   * True when signing is fully possible. Deliberately narrow: a partial
   * configuration (org id but no secret) is as unusable as none at all and must
   * not be treated as a half-working state.
   */
  isSigningConfigured(): boolean {
    return Boolean(this.cfg.orgId && this.cfg.signSecret);
  }

  /** True when the asset-management API can be called. */
  isAssetApiConfigured(): boolean {
    return Boolean(this.cfg.apiKey && this.cfg.workspaceId);
  }

  /**
   * Fingerprint of the loaded secret, safe to log. Proves WHICH secret is in
   * use without revealing it.
   */
  signSecretFingerprint(): string {
    const secret = this.cfg.signSecret;
    if (!secret) return 'none';
    let bytes: Buffer;
    try {
      bytes = Buffer.from(secret, 'base64');
    } catch {
      return 'undecodable';
    }
    return createHmac('sha256', bytes).update('fingerprint').digest('hex').slice(0, 12);
  }

  // ---------------------------------------------------------------------------
  // License URL signing
  // ---------------------------------------------------------------------------

  /**
   * Mint a short-lived, asset-scoped Widevine/FairPlay license URL.
   *
   * Transcribed from Gumlet's documented reference implementations:
   *   https://docs.gumlet.com/developers/drm/license-server-setup
   *
   *   stringToSign        = /{orgId}/{assetId}
   *   expires             = round(now_ms + lifetime * 1000)   // milliseconds
   *   signedString        = stringToSign + '?' + canonicalQuery
   *   token               = HMAC_SHA1(base64_decode(secret), signedString).hex
   *   licenseUrl          = .../{orgId}/{assetId}?token=..&expires=..[&hardware_secure=true]
   *
   * The Phase 0 harness proves this byte-identical to both Gumlet's JavaScript
   * and PHP examples; `scripts/verify-signing.mjs` in that project is the
   * regression harness and its vectors are mirrored in
   * `src/modules/playback/gumlet-signing.spec.ts`.
   */
  signLicenseUrl(params: {
    assetId: string;
    hardwareSecure?: boolean;
    tokenLifetimeSeconds?: number;
  }): GumletLicenseBundle {
    const { assetId } = params;
    const hardwareSecure = params.hardwareSecure ?? true;
    const lifetime = params.tokenLifetimeSeconds ?? this.cfg.tokenLifetimeSeconds;

    if (!assetId) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet DRM video is missing its asset ID',
      });
    }
    if (!this.isSigningConfigured()) {
      // Fail closed: never return a usable playback path without signing.
      this.logger.error('Gumlet DRM requested but GUMLET_ORG_ID / GUMLET_SIGN_SECRET are not set');
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'DRM is not configured on this platform',
      });
    }

    const stringToSign = `/${this.cfg.orgId}/${assetId}`;
    const expires = Math.round(Date.now() + lifetime * 1000);

    // Insertion order matters: this exact string is HMAC'd and must match what
    // the license server reconstructs. `token` is NEVER part of it.
    const canonical = new URLSearchParams();
    canonical.set('expires', String(expires));
    if (hardwareSecure) canonical.set('hardware_secure', 'true');
    const signedString = `${stringToSign}?${canonical.toString()}`;

    const secretBytes = Buffer.from(this.cfg.signSecret as string, 'base64');
    if (secretBytes.length === 0) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'Gumlet signing secret is not valid base64',
      });
    }

    const token = createHmac('sha1', secretBytes).update(signedString).digest('hex');

    // Request URL puts token first, then preserves the canonical order.
    const runtime = new URLSearchParams();
    runtime.set('token', token);
    runtime.set('expires', String(expires));
    if (hardwareSecure) runtime.set('hardware_secure', 'true');

    return {
      licenseUrl: `${WIDEVINE_LICENSE_BASE}${stringToSign}?${runtime.toString()}`,
      // NO trailing slash.
      //
      // Gumlet's own materials disagree with each other: the prefix declaration
      // reads `.../certificate/<ORG_ID>` while the runnable JS and PHP samples
      // both print `.../certificate/<ORG_ID>/`. Resolved in favour of the form
      // without the slash, because that is what this account's DRM Credentials
      // page actually displays — the dashboard is the value the provider hands
      // you for your own organisation, so it outranks a copy-paste sample.
      // Verified against the live account on 2026-10-10.
      certificateUrl: this.cfg.orgId ? `${FAIRPLAY_CERT_BASE}/${this.cfg.orgId}` : null,
      manifestUrl: null,
      expires,
      expiresIso: new Date(expires).toISOString(),
      signedString,
      hardwareSecure,
      // No fallback. See the class docstring.
      videoRobustness: ['HW_SECURE_ALL'],
      audioRobustness: ['HW_SECURE_ALL'],
    };
  }

  /** Build the FairPlay variant of the same signed token. */
  signFairPlayLicenseUrl(params: { assetId: string; hardwareSecure?: boolean }): string {
    const bundle = this.signLicenseUrl(params);
    return bundle.licenseUrl.replace(WIDEVINE_LICENSE_BASE, FAIRPLAY_LICENSE_BASE);
  }

  /**
   * TEMPORARY (playback hotfix): URL of Gumlet's own embed player for a DRM
   * asset, so web clients can use Gumlet's player instead of our Shaka setup.
   *
   *   https://play.gumlet.io/embed/{assetId}?token=..&expires=..
   *
   * Gumlet's embed reference documents `token` ("DRM playback token") and
   * `expires` (milliseconds since epoch) as required for DRM-encrypted videos
   * and links both to the licence-server "generate token and expiry" section,
   * so the token is produced by the exact same HMAC as `signLicenseUrl`.
   * `hardware_secure` is NOT part of the embed's documented parameters, so it
   * is left out of the signed string; the embed could not pass it on.
   *
   * Only ever called after every entitlement/device/concurrency check in
   * `issueTicket` has passed. Fails closed exactly like `signLicenseUrl`.
   */
  signEmbedUrl(params: { assetId: string; tokenLifetimeSeconds?: number }): string {
    const bundle = this.signLicenseUrl({
      assetId: params.assetId,
      hardwareSecure: false,
      tokenLifetimeSeconds: params.tokenLifetimeSeconds,
    });
    const token = new URL(bundle.licenseUrl).searchParams.get('token');
    if (!token) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED, {
        message: 'Could not sign the Gumlet embed URL',
      });
    }
    const query = new URLSearchParams();
    query.set('token', token);
    query.set('expires', String(bundle.expires));
    return `${GUMLET_EMBED_BASE}/${encodeURIComponent(params.assetId)}?${query.toString()}`;
  }

  /**
   * Manifest URL for a Gumlet-backed video.
   *
   * NOT guessed: the convention is
   *   https://video.gumlet.io/{workspaceId}/{assetId}/main.mpd
   * which is exactly the `dash_playback_url` Gumlet returns from the Asset
   * API (verified against the official Create Asset reference). We prefer the
   * stored value returned by Gumlet and only fall back to this shape when the
   * asset was created by hand.
   */
  dashManifestUrl(params: { assetId: string; workspaceId?: string | null }): string {
    return `${this.assetBaseUrl(params)}/main.mpd`;
  }

  /**
   * HLS manifest URL for a Gumlet-backed video. Used for FairPlay only.
   *
   * Gumlet publishes FairPlay for HLS only: their compatibility matrix has a
   * `HLS FairPlay` column and no `DASH FairPlay` column at all. A DASH manifest
   * from Gumlet carries a Widevine PSSH and nothing an Apple CDM can negotiate,
   * so Safari cannot play it. The FairPlay keys are instead signalled in the
   * HLS playlists via `KEYFORMAT=com.apple.streamingkeydelivery` with `skd://`
   * init data, which is the form Shaka's default init-data transform handles.
   *
   * Same construction convention as the DASH URL above, with `main.m3u8`.
   */
  hlsManifestUrl(params: { assetId: string; workspaceId?: string | null }): string {
    return `${this.assetBaseUrl(params)}/main.m3u8`;
  }

  /** Shared workspace resolution and base path for Gumlet playback URLs. */
  private assetBaseUrl(params: { assetId: string; workspaceId?: string | null }): string {
    const workspaceId = params.workspaceId ?? this.cfg.workspaceId;
    if (!workspaceId) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet workspace ID is not configured',
      });
    }
    return `https://video.gumlet.io/${workspaceId}/${params.assetId}`;
  }

  // ---------------------------------------------------------------------------
  // Asset lifecycle (verified against Gumlet's Create Asset reference)
  // ---------------------------------------------------------------------------

  /**
   * Create a Gumlet asset from a source URL.
   *
   * POST https://api.gumlet.com/v1/video/assets
   *   Authorization: Bearer <GUMLET_API_KEY>
   *   { format: "ABR", workspace_id, input, enable_drm, resolution, title, ... }
   *
   * `input` must be a URL Gumlet can fetch - we pass a short-lived presigned
   * R2 URL for the already-uploaded source object.
   */
  async createAsset(params: {
    sourceUrl: string;
    title?: string | null;
    enableDrm?: boolean;
    resolutions?: string[];
    tag?: string[];
  }): Promise<{ assetId: string; status: string; playbackUrl: string | null }> {
    // The only call that sends Gumlet new work. Every caller is stopped here.
    assertGumletProcessingEnabled();
    if (!this.isAssetApiConfigured()) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet asset API is not configured (GUMLET_API_KEY / GUMLET_WORKSPACE_ID)',
      });
    }

    const body: Record<string, unknown> = {
      format: 'ABR',
      workspace_id: this.cfg.workspaceId,
      input: params.sourceUrl,
      enable_drm: params.enableDrm ?? true,
      resolution: (params.resolutions ?? this.cfg.resolutions).join(','),
      // Never expose a downloadable MP4 of a paid lesson.
      mp4_access: false,
    };
    if (params.title) body.title = params.title;
    if (params.tag?.length) body.tag = params.tag;

    // Bounded, and a lost answer is reported as exactly that. Creation is the
    // one Gumlet call that is not safe to repeat: if the request reached Gumlet
    // and only the response was lost, an asset exists (tagged with the video
    // id) and a retry would create a second, separately billed one. So no
    // answer is NOT a transient provider error here - see
    // GumletCreationOutcomeUnknownError.
    const timeoutMs = GUMLET_CREATE_TIMEOUT_MS;
    let res: Response;
    try {
      res = await fetch('https://api.gumlet.com/v1/video/assets', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.cfg.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // The one failure that proves the request never left this machine: the
      // name did not resolve or the connection was refused. Nothing can exist
      // at Gumlet, so this one is safe to retry like any provider blip.
      const causeCode = (error as { cause?: { code?: string } } | null)?.cause?.code;
      if (causeCode && GUMLET_NOT_SENT_CODES.has(causeCode)) {
        throw new GumletRequestError(`Gumlet asset creation could not connect (${causeCode})`, true, null);
      }
      const name = (error as { name?: string } | null)?.name;
      const reason =
        name === 'TimeoutError' || name === 'AbortError' ? `no answer within ${timeoutMs} ms` : 'network error';
      throw new GumletCreationOutcomeUnknownError(params.tag ?? [], reason);
    }

    // The body is read under the same deadline. A success status whose body
    // could not be read means Gumlet accepted the request: outcome unknown.
    let bodyUnreadable = false;
    const json = (await res.json().catch(() => {
      bodyUnreadable = true;
      return null;
    })) as
      | { asset_id?: string; status?: string; output?: { playback_url?: string } }
      | { error?: { code?: string; message?: string } }
      | null;

    if (res.ok && (bodyUnreadable || !json || !('asset_id' in json) || !json.asset_id)) {
      throw new GumletCreationOutcomeUnknownError(params.tag ?? [], `HTTP ${res.status} without a readable asset id`);
    }

    if (!res.ok || !json || 'error' in json) {
      const err = (json as { error?: { message?: string } } | null)?.error;
      this.logger.error(`Gumlet createAsset failed (${res.status}): ${err?.message ?? 'unknown'}`);
      throw new AppException(ErrorCode.VIDEO_PROCESSING_FAILED, {
        message: err?.message ?? `Gumlet asset creation failed with HTTP ${res.status}`,
      });
    }

    return {
      assetId: (json as { asset_id: string }).asset_id,
      status: (json as { status?: string }).status ?? 'unknown',
      playbackUrl: (json as { output?: { playback_url?: string } }).output?.playback_url ?? null,
    };
  }

  /**
   * Poll an asset. Uses Gumlet's documented asset endpoint, which is the
   * `status_url` returned at creation time.
   */
  async getAsset(assetId: string): Promise<GumletAssetStatus> {
    if (!this.isAssetApiConfigured()) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet asset API is not configured',
      });
    }

    const res = await this.timedFetch(`https://api.gumlet.com/v1/video/assets/${encodeURIComponent(assetId)}`, {
      headers: { authorization: `Bearer ${this.cfg.apiKey}` },
    }, 'Gumlet asset lookup');

    const json = (await res.json().catch(() => null)) as
      | { status?: string; progress?: number; output?: { playback_url?: string; dash_playback_url?: string }; error?: { message?: string } }
      | { error?: { message?: string } }
      | null;

    if (!res.ok) {
      throw new GumletRequestError(
        `Gumlet asset lookup failed with HTTP ${res.status}`,
        isTransientHttpStatus(res.status),
        res.status,
      );
    }
    if (!json) {
      // A 2xx with an unreadable body is the provider misbehaving, not an answer.
      throw new GumletRequestError('Gumlet asset lookup returned an unreadable body', true, res.status);
    }

    if ('error' in json && json.error && Object.keys(json).length === 1) {
      throw new GumletRequestError(json.error.message ?? 'Gumlet asset lookup failed', false, res.status);
    }

    const a = json as {
      status?: string;
      progress?: number;
      output?: { playback_url?: string; dash_playback_url?: string };
      input?: {
        duration?: number;
        width?: number;
        height?: number;
        fps?: number;
        transformations?: { drm?: unknown };
      };
      error?: { message?: string; code?: string };
    };

    return {
      assetId,
      status: a.status ?? 'unknown',
      progress: a.progress ?? 0,
      playbackUrl: a.output?.playback_url ?? null,
      dashPlaybackUrl: a.output?.dash_playback_url ?? null,
      error: a.error?.message ?? null,
      errorCode: a.error?.code ?? null,
      durationSeconds: normalizeProviderDurationSeconds(a.input?.duration),
      width: positiveIntOrNull(a.input?.width),
      height: positiveIntOrNull(a.input?.height),
      frameRate: positiveNumberOrNull(a.input?.fps),
      drmSystems: a.input?.transformations
        ? parseGumletDrmSystems(a.input.transformations.drm)
        : null,
    };
  }

  /**
   * Every asset in this workspace that carries `tag` (read-only GET).
   *
   * This is what makes asset creation idempotent: before creating an asset for
   * a video, and after a create whose answer was lost, the ingest asks Gumlet
   * which assets already carry that video's tag. The query uses the normalised
   * tag (see `gumletVideoTag`).
   *
   * Throws a GumletRequestError when the answer is not a complete, readable
   * list: a caller that cannot see the full list must not conclude "no asset
   * exists" and create one. More than GUMLET_TAG_LOOKUP_MAX results is treated
   * the same way (non-transient) because it cannot be a normal state for one
   * video and paging through it is not something to guess at.
   */
  async findAssetsByTag(tag: string): Promise<GumletAssetCandidate[]> {
    if (!this.isAssetApiConfigured()) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet asset API is not configured',
      });
    }
    const normalized = normalizeGumletTag(tag);
    const url =
      `https://api.gumlet.com/v1/video/assets/list/${encodeURIComponent(this.cfg.workspaceId as string)}` +
      `?tag=${encodeURIComponent(normalized)}`;
    const res = await this.timedFetch(url, { headers: { authorization: `Bearer ${this.cfg.apiKey}` } }, 'Gumlet asset lookup by tag');
    if (!res.ok) {
      throw new GumletRequestError(
        `Gumlet asset lookup by tag failed with HTTP ${res.status}`,
        isTransientHttpStatus(res.status),
        res.status,
      );
    }
    const json = (await res.json().catch(() => null)) as
      | { all_assets?: unknown[]; total_asset_count?: number }
      | unknown[]
      | null;
    const list = Array.isArray(json) ? json : json && Array.isArray(json.all_assets) ? json.all_assets : null;
    if (!list) {
      throw new GumletRequestError('Gumlet asset lookup by tag returned an unreadable body', true, res.status);
    }
    const total = !Array.isArray(json) && typeof json?.total_asset_count === 'number' ? json.total_asset_count : list.length;
    if (list.length > GUMLET_TAG_LOOKUP_MAX || total > list.length) {
      throw new GumletRequestError(
        `Gumlet lists ${total} assets for one video tag; refusing to decide automatically`,
        false,
        res.status,
      );
    }
    return list.map((raw) => toCandidate(raw));
  }

  /**
   * Read the account's current allowance.
   *
   * WHY THIS IS HERE
   *
   * A quota rejection is a permanent failure until an operator changes the
   * plan. Without a way to ASK the account how much room is left, the only
   * honest answer to "can this video be processed again?" is a guess - and the
   * guess that gets made is "yes, press retry", which is what produced a
   * dashboard button that could never work.
   *
   * `GET /v1/org/data` is the endpoint the provider already documents for
   * this, and it is read-only.
   *
   * It throws rather than returning a partial answer: a caller that cannot
   * confirm the allowance must not act as though it had.
   */
  async getAccountQuota(): Promise<GumletAccountQuota> {
    if (!this.isAssetApiConfigured()) {
      throw new AppException(ErrorCode.VIDEO_UNAVAILABLE, {
        message: 'Gumlet asset API is not configured',
      });
    }

    const res = await this.timedFetch(
      'https://api.gumlet.com/v1/org/data',
      { headers: { authorization: `Bearer ${this.cfg.apiKey}` } },
      'Gumlet account read',
    );

    const json = (await res.json().catch(() => null)) as {
      plan?: string;
      plan_data?: {
        video?: {
          display_name?: string;
          quota?: { storage?: number; bandwidth?: number };
          usage?: { storage?: number };
          storage_data_unit?: string;
          max_allowed_processing_duration?: number;
        };
      };
    } | null;

    if (!res.ok || !json) {
      throw new GumletRequestError(
        `Gumlet account read failed with HTTP ${res.status}`,
        isTransientHttpStatus(res.status),
        res.status,
      );
    }

    const video = json.plan_data?.video;
    const numberOrNull = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;

    return {
      plan: json.plan ?? null,
      planDisplayName: video?.display_name ?? null,
      storageQuotaSeconds: numberOrNull(video?.quota?.storage),
      storageUsageSeconds: numberOrNull(video?.usage?.storage),
      bandwidthQuota: numberOrNull(video?.quota?.bandwidth),
      maxProcessingDurationSeconds: numberOrNull(video?.max_allowed_processing_duration),
      storageDataUnit: video?.storage_data_unit ?? null,
    };
  }

  /**
   * Reads a (public, unsigned) Gumlet manifest for verification.
   *
   * Returns the status and body for any HTTP answer; throws a transient
   * GumletRequestError only when no answer arrived (timeout, network). The
   * caller decides which statuses are definitive.
   */
  async fetchManifest(url: string): Promise<{ status: number; ok: boolean; text: string }> {
    const res = await this.timedFetch(url, {}, 'Manifest read');
    const text = res.ok ? await res.text() : '';
    return { status: res.status, ok: res.ok, text };
  }

  /**
   * fetch() with the configured timeout. A timeout or network failure becomes
   * a TRANSIENT GumletRequestError, never an unbounded wait.
   */
  private async timedFetch(url: string, init: RequestInit, what: string): Promise<Response> {
    const timeoutMs = this.cfg.httpTimeoutMs ?? 5000;
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const name = (error as Error)?.name;
      const reason = name === 'TimeoutError' || name === 'AbortError' ? `timed out after ${timeoutMs} ms` : 'network error';
      throw new GumletRequestError(`${what} failed: ${reason}`, true, null);
    }
  }

  /** A non-forgeable placeholder used by tests and by dry-run validation. */
  static syntheticAssetId(prefix = 'test'): string {
    return `${prefix}${randomBytes(5).toString('hex')}`;
  }

  /**
   * Is an asset finished and usable for DRM playback?
   *
   * Gumlet reports asset status as a free-form string. The observed values on a
   * real asset are `upload-pending`, `queued`, `processing`, `ready`, `errored`,
   * `failed`. Rather than trusting a single string, this accepts the terminal
   * success state and rejects everything else, so a new/unknown status is
   * treated as "not ready" - a fail-closed default. A completed status that we
   * have not seen before therefore blocks playback instead of allowing it.
   */
  isAssetPlayable(status: string): boolean {
    return status === 'ready';
  }

  /**
   * Does the asset's packaging actually include DRM?
   *
   * The Asset API echoes the transformations back. A CENC/cbcs
   * `ContentProtection` entry with a `default_KID` in the DASH manifest is the
   * authoritative signal; this mirrors that as a schema check so a
   * mis-packaged asset (DRM not applied) cannot be marked playable.
   */
  assetHasDrm(manifestText: string): boolean {
    if (!manifestText) return false;
    return /schemeIdUri="urn:mpeg:dash:mp4protection:2011"/.test(manifestText) && /cenc:default_KID="/.test(manifestText);
  }
}