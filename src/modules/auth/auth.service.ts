import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AccountDeletionStatus,
  AccountStatus,
  AuditAction,
  DeviceStatus,
  type Prisma,
  SecurityEventType,
  SecuritySeverity,
  SessionStatus,
  UserRole,
} from '@prisma/client';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import type { DeviceContext } from '../../common/types/request-context';
import type { AuthConfig } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DevicesService } from '../devices/devices.service';
import { SecurityEventService } from '../security/security-event.service';
import { UsersService } from '../users/users.service';

import type { LoginDto } from './dto/login.dto';
import type { RegisterDto } from './dto/register.dto';
import { REFRESH_RECOVERY_SECONDS, readRefreshRecoveryKey, verifyRefreshRecoveryProof } from './refresh-recovery';
import { PasswordService } from './password.service';
import { TokenService, proofRefreshAudience } from './token.service';

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
  device: DeviceContext;
  refreshRecoveryKey?: string;
  refreshRecoveryProof?: string;
}

export interface AuthResult {
  user: unknown;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshRecovery?: true;
  /** Device state, so the client can explain a binding problem immediately. */
  device: {
    authorized: boolean;
    status: DeviceStatus | null;
    reason?: string;
  };
}

/**
 * Authentication.
 *
 * Shape note: the login/register response is exactly
 * `{ user, accessToken, refreshToken, expiresIn }` because that is what the
 * shipped mobile client's `AuthResponse` expects. The extra `device` block is
 * additive — the client ignores unknown fields — and lets a future build tell
 * the student *why* protected content is locked without an extra round trip.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly cfg: AuthConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly devices: DevicesService,
    private readonly security: SecurityEventService,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.cfg = config.getOrThrow<AuthConfig>('auth');
  }

  // ---------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------

  /**
   * Student self-registration. There is no OTP in this product (spec §12), so
   * the phone number is trusted as an identifier only — it is never used as a
   * verification channel, and an unverified number can't be used to take over
   * an account because password reset is a human, administrative process.
   */
  async register(dto: RegisterDto, meta: RequestMeta): Promise<AuthResult> {
    const phone = UsersService.normalizePhone(dto.phone);

    const existing = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (existing) {
      throw new AppException(ErrorCode.PHONE_ALREADY_REGISTERED, {
        fields: { phone: ['already registered'] },
      });
    }

    // Referential integrity for the academic selection: a client could post a
    // department that belongs to a different faculty.
    await this.users.assertAcademicSelectionIsCoherent({
      universityId: dto.universityId,
      facultyId: dto.facultyId,
      studyType: dto.studyType,
      departmentId: dto.departmentId,
      academicYearId: dto.academicYearId,
    });

    const passwordHash = await this.passwords.hash(dto.password);

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          phone,
          passwordHash,
          fullName: dto.fullName.trim().replace(/\s+/g, ' '),
          // Role is never taken from the request body. The public registration
          // endpoint mints students and nothing else.
          role: UserRole.STUDENT,
          status: AccountStatus.ACTIVE,
          gender: dto.gender,
          locale: dto.locale ?? 'en',
          studentProfile: {
            create: {
              universityId: dto.universityId,
              facultyId: dto.facultyId,
              departmentId: dto.departmentId,
              academicYearId: dto.academicYearId,
            },
          },
          notificationPrefs: { create: {} },
        },
        select: { id: true, role: true, phone: true, fullName: true },
      });

      await tx.auditLog.create({
        data: {
          actorId: created.id,
          actorRole: UserRole.STUDENT,
          action: AuditAction.CREATE,
          entity: 'user',
          entityId: created.id,
          after: { phone: created.phone, role: created.role },
          ipAddress: meta.ip ?? null,
          requestId: meta.requestId ?? null,
          note: 'Self-registration',
        },
      });

      return created;
    });

    return this.establishSession(user.id, meta, 'register');
  }

  // ---------------------------------------------------------------------------
  // Login
  // ---------------------------------------------------------------------------

  /**
   * The phone + password check, shared by sign-in and the account-deletion
   * cancel flow so both get the same timing equalisation, lockout and
   * failed-attempt accounting. Returns the user only when the password is
   * correct. Account status is deliberately NOT checked here: each caller
   * decides what a correct password on a disabled or pending account means.
   */
  async verifyCredentials(phoneInput: string, password: string, meta: RequestMeta) {
    const phone = UsersService.normalizePhone(phoneInput);

    const user = await this.prisma.user.findUnique({
      where: { phone },
      select: {
        id: true,
        passwordHash: true,
        role: true,
        status: true,
        deletedAt: true,
        failedLoginCount: true,
        lockedUntil: true,
      },
    });

    if (!user || user.deletedAt) {
      // Spend the same CPU as a real verification so response time doesn't
      // reveal whether the number is registered.
      await this.passwords.burnTiming(password);
      await this.security.record({
        type: SecurityEventType.LOGIN_FAILED,
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
        deviceKey: meta.device.deviceKey,
        message: 'Login attempt for unknown phone',
        metadata: { phone: this.maskPhone(phone) },
      });
      throw new AppException(ErrorCode.INVALID_CREDENTIALS);
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      throw new AppException(ErrorCode.RATE_LIMITED, {
        message: 'Too many failed attempts; try again later',
        details: {
          retryAfterSeconds: Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000),
        },
      });
    }

    const valid = await this.passwords.verify(user.passwordHash, password);

    if (!valid) {
      await this.registerFailedAttempt(
        user.id,
        user.failedLoginCount,
        user.lockedUntil,
        meta,
      );
      throw new AppException(ErrorCode.INVALID_CREDENTIALS);
    }

    return user;
  }

  async login(dto: LoginDto, meta: RequestMeta): Promise<AuthResult> {
    const user = await this.verifyCredentials(dto.phone, dto.password, meta);

    // Status is checked AFTER the password so a disabled-account response
    // can't be used to enumerate valid numbers.
    if (
      user.status === AccountStatus.DISABLED ||
      user.status === AccountStatus.SUSPENDED
    ) {
      throw new AppException(ErrorCode.ACCOUNT_DISABLED, {
        message: `Account is ${user.status.toLowerCase()}`,
      });
    }
    if (user.status === AccountStatus.PENDING) {
      throw new AppException(ErrorCode.ACCOUNT_PENDING);
    }

    // A pending account deletion (owner decision D5) blocks ordinary use. It
    // is checked after the password, like the status checks above, so the
    // answer cannot be used to learn which numbers have asked for deletion.
    // The cancel flow (`POST /auth/account-deletion/cancel`) is the way back.
    const deletion = await this.prisma.accountDeletionRequest.findFirst({
      where: {
        userId: user.id,
        status: { in: [AccountDeletionStatus.PENDING, AccountDeletionStatus.PROCESSING] },
      },
      select: { status: true, scheduledFor: true },
    }).catch((error: unknown) => {
      // P2021 = the table does not exist: the API was deployed before its
      // migration. No request can exist then, so sign-in must not break.
      if ((error as { code?: string })?.code === 'P2021') return null;
      throw error;
    });
    if (deletion) {
      const cancellable =
        deletion.status === AccountDeletionStatus.PENDING &&
        deletion.scheduledFor.getTime() > Date.now();
      throw new AppException(ErrorCode.ACCOUNT_DELETION_PENDING, {
        message: cancellable
          ? 'This account is scheduled for deletion. Cancel the deletion to sign in again.'
          : 'This account is being deleted and can no longer be restored.',
        details: { scheduledFor: deletion.scheduledFor.toISOString(), cancellable },
      });
    }

    // Opportunistic upgrade if the hashing parameters were raised.
    if (this.passwords.needsRehash(user.passwordHash)) {
      const rehashed = await this.passwords.hash(dto.password);
      await this.prisma.user
        .update({ where: { id: user.id }, data: { passwordHash: rehashed } })
        .catch(() => undefined);
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });

    return this.establishSession(user.id, meta, 'login');
  }

  private async registerFailedAttempt(
    userId: string,
    currentCount: number,
    lockedUntil: Date | null,
    meta: RequestMeta,
  ): Promise<void> {
    // A lock that has run out closes the window it was counting. Only success
    // reset the counter before, so the count stayed at the threshold after the
    // lock expired and a single typo re-locked the account for another full
    // lockout period.
    const lockExpired = lockedUntil !== null && lockedUntil.getTime() <= Date.now();
    const previous = lockExpired ? 0 : currentCount;
    const next = previous + 1;
    const shouldLock = next >= this.cfg.maxFailedLogins;

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        failedLoginCount: next,
        lockedUntil: shouldLock
          ? new Date(Date.now() + this.cfg.lockoutMinutes * 60_000)
          : null,
      },
    });

    await this.security.record({
      type: SecurityEventType.LOGIN_FAILED,
      severity: shouldLock ? SecuritySeverity.MEDIUM : SecuritySeverity.LOW,
      userId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      deviceKey: meta.device.deviceKey,
      message: shouldLock
        ? `Account locked for ${this.cfg.lockoutMinutes} minutes after ${next} failures`
        : `Failed login ${next}/${this.cfg.maxFailedLogins}`,
    });
  }

  // ---------------------------------------------------------------------------
  // Session establishment (shared by login and register)
  // ---------------------------------------------------------------------------

  private async establishSession(
    userId: string,
    meta: RequestMeta,
    origin: 'login' | 'register',
  ): Promise<AuthResult> {
    const user = await this.users.findAuthUser(userId);

    const resolution = await this.devices.resolveOnLogin(userId, user.role, meta.device, {
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    const recoveryKey =
      origin === 'login' &&
      process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED === 'true' &&
      user.role === UserRole.STUDENT &&
      resolution.authorized && resolution.deviceId &&
      ['android', 'ios'].includes(meta.device.platform ?? '')
        ? readRefreshRecoveryKey(meta.refreshRecoveryKey)
        : null;
    const session = await this.prisma.session.create({
      data: {
        userId,
        deviceId: resolution.deviceId,
        ...(recoveryKey ? { refreshRecoveryPublicKey: recoveryKey } : {}),
        ipAddress: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 500) ?? null,
        appVersion: meta.device.appVersion,
        platform: meta.device.platform,
        expiresAt: new Date(Date.now() + this.cfg.refreshTtl * 1000),
      },
    });

    const issued = await this.tokens.issue({
      userId,
      sessionId: session.id,
      role: user.role,
      refreshProofBound: Boolean(recoveryKey),
    });

    await this.prisma.refreshToken.create({
      data: {
        userId,
        sessionId: session.id,
        tokenHash: issued.refreshTokenHash,
        familyId: issued.familyId,
        expiresAt: issued.refreshExpiresAt,
      },
    });

    await this.security.record({
      type: SecurityEventType.LOGIN_SUCCESS,
      userId,
      sessionId: session.id,
      deviceKey: meta.device.deviceKey,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      message: `${origin} from ${meta.device.platform ?? 'unknown platform'}`,
    });

    return {
      user: await this.users.toPublicUser(userId),
      ...(recoveryKey ? { refreshRecovery: true as const } : {}),
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      expiresIn: issued.expiresIn,
      device: {
        authorized: resolution.authorized,
        status: resolution.status,
        reason: resolution.reason,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Refresh
  // ---------------------------------------------------------------------------

  /**
   * Rotating refresh with reuse detection.
   *
   * Every refresh mints a new token and marks the old one used. Presenting an
   * already-used token means either a replay or a stolen token being raced
   * against the legitimate client — in both cases the safe response is to kill
   * the whole family, so the attacker and the victim both have to sign in
   * again.
   */
  async refresh(refreshToken: string, meta: RequestMeta): Promise<AuthResult> {
    const result = await this.rotateRefresh(refreshToken, meta, false);
    this.noteDeviceBuild(result, meta);
    return result;
  }

  /**
   * The refresh succeeded; the app is running NOW, on whatever build it says.
   *
   * A device's descriptor used to be refreshed only at sign-in, and a student
   * who updates the app stays signed in - so the server kept describing the
   * install they had months ago. Refreshing the build here keeps it current
   * within one access-token lifetime of the app being opened.
   *
   * Deliberately outside the rotation, after it, and not awaited: it is not
   * part of the refresh, cannot delay it and cannot fail it.
   */
  private noteDeviceBuild(result: AuthResult, meta: RequestMeta): void {
    try {
      const userId = (result.user as { id?: unknown } | null | undefined)?.id;
      if (typeof userId !== 'string') return;
      void Promise.resolve(this.devices.noteAppBuild(userId, meta.device)).catch(() => undefined);
    } catch {
      // Never part of the refresh outcome.
    }
  }

  private async rotateRefresh(
    refreshToken: string,
    meta: RequestMeta,
    isRetry: boolean,
  ): Promise<AuthResult> {
    let claims;
    try {
      claims = await this.tokens.verifyRefresh(refreshToken);
    } catch {
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Refresh token is invalid or expired',
      });
    }

    const hash = TokenService.hashToken(refreshToken);

    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: hash },
      include: {
        session: {
          select: {
            id: true, status: true, deviceId: true, refreshRecoveryPublicKey: true,
            device: { select: { id: true, deviceKey: true, status: true } },
          },
        },
        replacedBy: { select: { id: true, tokenHash: true, expiresAt: true } },
        user: {
          select: {
            id: true,
            role: true,
            status: true,
            deletedAt: true,
            credentialsChangedAt: true,
          },
        },
      },
    });

    if (!stored) {
      // Signature was valid but we have no record: the token was already
      // rotated away and pruned, or it is forged with a leaked secret.
      await this.security.record({
        type: SecurityEventType.TOKEN_REUSE,
        severity: SecuritySeverity.CRITICAL,
        userId: claims.sub,
        sessionId: claims.sid,
        ipAddress: meta.ip,
        message: 'Refresh token not found for a valid signature',
      });
      await this.revokeFamily(claims.fam, 'Unknown refresh token presented');
      throw new AppException(ErrorCode.SESSION_EXPIRED);
    }

    if (stored.revokedAt) {
      // Explicitly revoked — by logout, an administrator, or a previous reuse
      // detection. Never resurrectable, however recent.
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Refresh token revoked',
      });
    }

    const boundKey = stored.session.refreshRecoveryPublicKey;
    if ((claims.aud === proofRefreshAudience(this.cfg.audience)) !== Boolean(boundKey)) {
      throw new AppException(ErrorCode.SESSION_EXPIRED);
    }
    const device = stored.session.device;
    const proofDevice = boundKey && device?.status === DeviceStatus.ACTIVE &&
      device.deviceKey === meta.device.deviceKey
      ? { id: device.id, key: device.deviceKey }
      : null;
    const proof = boundKey && proofDevice
      ? verifyRefreshRecoveryProof(boundKey, meta.refreshRecoveryProof, hash)
      : null;
    // The enrolled phone, with a wrong clock. Nothing is issued or spent, and
    // the family is not revoked: a replayed old proof gains nothing from this.
    if (proof === 'stale') throw new AppException(ErrorCode.REFRESH_PROOF_RETRY);

    // The app saves one operation before it sends and repeats only that one. A
    // valid proof for another means the token and its key exist in two places.
    const copied = Boolean(stored.usedAt && proof && proof.operation !== stored.recoveryOperation);

    if (stored.usedAt && (!proof || copied)) {
      // Already rotated. This is the single-use guarantee doing its job — but it
      // cannot, on its own, distinguish a stolen token being replayed from one
      // browser firing two requests at the same instant. Both present the same
      // token twice within a second or two, and revoking the family for both
      // turned ordinary navigation into a logout.
      //
      // So within a short grace window this is answered as an idempotent retry: a
      // fresh pair is issued into the same family and the session survives.
      // Beyond the window it is treated as what it usually is — replay — and the
      // family is revoked exactly as before.
      const ageSeconds = (Date.now() - stored.usedAt.getTime()) / 1000;

      if (!copied && ageSeconds <= this.cfg.refreshReuseGraceSeconds) {
        // An enrolled family must never downgrade to bearer-only recovery.
        if (boundKey) throw new AppException(ErrorCode.SESSION_EXPIRED);
        return this.reissueFromSuccessor(stored, meta);
      }

      await this.security.record({
        type: SecurityEventType.TOKEN_REUSE,
        severity: SecuritySeverity.CRITICAL,
        userId: stored.userId,
        sessionId: stored.sessionId,
        ipAddress: meta.ip,
        userAgent: meta.userAgent,
        message: 'Reuse of a rotated refresh token — revoking the token family',
        metadata: { classification: copied ? 'second_operation' : 'after_grace', ageSeconds: Math.round(ageSeconds) },
      });
      await this.revokeFamily(stored.familyId, 'Refresh token reuse detected');
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Refresh token already used',
      });
    }

    if (boundKey && !proof) throw new AppException(ErrorCode.SESSION_EXPIRED);

    if (stored.expiresAt.getTime() <= Date.now()) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Refresh token expired',
      });
    }

    if (stored.session.status !== SessionStatus.ACTIVE) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, { message: 'Session revoked' });
    }

    const user = stored.user;
    if (
      user.deletedAt ||
      user.status === AccountStatus.DISABLED ||
      user.status === AccountStatus.SUSPENDED
    ) {
      throw new AppException(ErrorCode.ACCOUNT_DISABLED);
    }

    if (stored.createdAt.getTime() < user.credentialsChangedAt.getTime() - 1000) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Credentials changed after this token was issued',
      });
    }

    const successor = stored.usedAt ? stored.replacedBy : null;
    if (stored.usedAt && (
      !proof || !proofDevice || !successor ||
      !stored.recoveryUntil || stored.recoveryUntil.getTime() <= Date.now()
    )) throw new AppException(ErrorCode.SESSION_EXPIRED);

    const rotationAt = stored.usedAt ?? new Date();
    const issued = await this.tokens.issue({
      userId: user.id,
      sessionId: stored.sessionId,
      role: user.role,
      familyId: stored.familyId,
      recovery: proof ? {
        parentId: stored.id,
        operation: proof.operation,
        issuedAt: rotationAt,
        expiresAt: successor?.expiresAt,
      } : undefined,
    });

    const response = await this.prepareRefreshResponse(user.id, issued, meta);

    if (successor && proof && proofDevice) {
      if (issued.refreshTokenHash !== successor.tokenHash) {
        throw new AppException(ErrorCode.SESSION_EXPIRED);
      }
      await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const accepted = await tx.refreshToken.updateMany({
          where: {
            id: stored.id,
            revokedAt: null,
            recoveryOperation: proof.operation,
            recoveryUntil: { gt: now },
            recoveryRemaining: { gt: 0 },
            NOT: { recoveryNonces: { has: proof.nonce } },
            replacedBy: { is: {
              id: successor.id, usedAt: null, revokedAt: null, expiresAt: { gt: now },
            } },
          },
          data: { recoveryNonces: { push: proof.nonce }, recoveryRemaining: { decrement: 1 } },
        });
        if (accepted.count !== 1) {
          // Android's HTTP stack may resend one request by itself when a
          // connection drops. That copy gets no credentials, but it is no
          // reason to end a session whose successor is still unspent.
          const resent = await tx.refreshToken.count({
            where: {
              id: stored.id,
              revokedAt: null,
              recoveryOperation: proof.operation,
              recoveryNonces: { has: proof.nonce },
              replacedBy: { is: { id: successor.id, usedAt: null, revokedAt: null } },
            },
          });
          throw new AppException(
            resent ? ErrorCode.REFRESH_PROOF_RETRY : ErrorCode.SESSION_EXPIRED,
          );
        }
        await this.renewRefreshSession(tx, stored.sessionId, user, undefined, proofDevice);
      });
      return response;
    }

    const rotated = await this.prisma.$transaction(async (tx) => {
      // Compare-and-set (audit F-12). `stored` was read outside this
      // transaction, so two refreshes presenting the same token at the same
      // instant could both pass the `usedAt` check above, both create a
      // successor and both commit: two live chains in one family, the second
      // `replacedById` silently overwriting the first. Claiming the row only
      // while it is still unused makes exactly one of them the rotation; under
      // READ COMMITTED the loser's UPDATE waits for the winner's commit,
      // re-evaluates `usedAt IS NULL`, and matches nothing.
      const claimed = await tx.refreshToken.updateMany({
        where: { id: stored.id, usedAt: null, revokedAt: null },
        data: proof ? {
          usedAt: rotationAt,
          recoveryOperation: proof.operation,
          recoveryUntil: new Date(rotationAt.getTime() + REFRESH_RECOVERY_SECONDS * 1000),
          recoveryNonces: [proof.nonce],
          recoveryRemaining: 31,
        } : { usedAt: new Date() },
      });
      if (claimed.count !== 1) return false;

      await this.renewRefreshSession(tx, stored.sessionId, user, issued.refreshExpiresAt, proofDevice ?? undefined);

      const next = await tx.refreshToken.create({
        data: {
          userId: user.id,
          sessionId: stored.sessionId,
          tokenHash: issued.refreshTokenHash,
          familyId: stored.familyId,
          expiresAt: issued.refreshExpiresAt,
        },
      });

      await tx.refreshToken.update({
        where: { id: stored.id },
        data: { replacedById: next.id },
      });

      return true;
    });

    if (!rotated) {
      // The other request rotated this token a moment ago. Re-reading it now
      // finds `usedAt` set and takes the ordinary path for that case: the
      // grace-window reissue, or family revocation beyond the window. One
      // retry only; losing twice means something else is going on.
      if (isRetry) {
        throw new AppException(ErrorCode.SESSION_EXPIRED, {
          message: 'Refresh token rotation conflict',
        });
      }
      return this.rotateRefresh(refreshToken, meta, true);
    }

    return response;
  }

  /**
   * Answers a refresh token that was already rotated inside the grace window.
   *
   * Refresh tokens are stored only as SHA-256 hashes, so the plaintext of the
   * successor cannot be recovered here — only re-minted. That is fine: the
   * point is that the session survives and the caller receives a current,
   * usable pair rather than a 401. The successor stays valid alongside it, so
   * whichever token the browser ends up holding is good.
   *
   * Every check that could make the session unrecoverable still runs — the
   * session must be ACTIVE, the account usable, the credentials unchanged.
   * Arriving early rescues a race; it never resurrects a revoked, disabled or
   * expired session.
   */
  private async reissueFromSuccessor(
    spent: {
      userId: string;
      sessionId: string;
      familyId: string;
      expiresAt: Date;
      createdAt: Date;
      user: {
        id: string;
        role: UserRole;
        status: AccountStatus;
        deletedAt: Date | null;
        credentialsChangedAt: Date;
      };
      session: { id: string; status: SessionStatus; deviceId: string | null };
    },
    meta: RequestMeta,
  ): Promise<AuthResult> {
    const user = spent.user;

    if (spent.expiresAt.getTime() <= Date.now()) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Refresh token expired',
      });
    }

    if (spent.session.status !== SessionStatus.ACTIVE) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, { message: 'Session revoked' });
    }

    if (
      user.deletedAt ||
      user.status === AccountStatus.DISABLED ||
      user.status === AccountStatus.SUSPENDED
    ) {
      throw new AppException(ErrorCode.ACCOUNT_DISABLED);
    }

    // Same rule as the main path, and against the same field: `createdAt` is when
    // this token was minted. Comparing `expiresAt` here would compare a token's
    // *future* expiry against the credential change, which passes for any
    // account whose password changed this month and rejects an unrelated one.
    if (spent.createdAt.getTime() < user.credentialsChangedAt.getTime() - 1000) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, {
        message: 'Credentials changed after this token was issued',
      });
    }

    // Recorded, but deliberately not CRITICAL and not revoking: this is the
    // signature of two concurrent requests — a client bug being absorbed — not
    // evidence that a token was stolen. It stays visible for anyone reviewing
    // how often it happens.
    await this.security.record({
      type: SecurityEventType.TOKEN_REUSE,
      severity: SecuritySeverity.LOW,
      userId: user.id,
      sessionId: spent.sessionId,
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      message: 'Rotated refresh token replayed within the reuse grace window — reissued',
      metadata: { classification: 'within_grace' },
    });

    const issued = await this.tokens.issue({
      userId: user.id,
      sessionId: spent.sessionId,
      role: user.role,
      familyId: spent.familyId,
    });

    const response = await this.prepareRefreshResponse(user.id, issued, meta);

    // A real row, not a token minted into thin air: an unregistered token would
    // be read as forgery on its next presentation and revoke the family — the
    // exact failure this method exists to prevent.
    await this.prisma.$transaction(async (tx) => {
      await this.renewRefreshSession(tx, spent.sessionId, user, issued.refreshExpiresAt);
      await tx.refreshToken.create({
        data: {
          userId: user.id,
          sessionId: spent.sessionId,
          tokenHash: issued.refreshTokenHash,
          familyId: spent.familyId,
          expiresAt: issued.refreshExpiresAt,
        },
      });
    });

    return response;
  }

  private async prepareRefreshResponse(
    userId: string,
    issued: { accessToken: string; refreshToken: string; expiresIn: number },
    meta: RequestMeta,
  ): Promise<AuthResult> {
    // Build the response before consuming the predecessor or creating a successor.
    const startedAt = performance.now();
    let stage: 'device_status' | 'user_profile' = 'device_status';
    try {
      const device = await this.currentDeviceStatus(userId, meta.device.deviceKey);
      stage = 'user_profile';
      return {
        user: await this.users.toPublicUser(userId),
        accessToken: issued.accessToken,
        refreshToken: issued.refreshToken,
        expiresIn: issued.expiresIn,
        device,
      };
    } catch (error) {
      const requestId = meta.requestId ?? '';
      this.logger.warn({
        event: 'auth.refresh.response_assembly_failed',
        requestId: /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId) ? requestId : null,
        rotation: 'not_committed',
        stage,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      throw error;
    }
  }

  private async renewRefreshSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
    user: { id: string; role: UserRole; status: AccountStatus; credentialsChangedAt: Date },
    expiresAt: Date | undefined,
    proofDevice?: { id: string; key: string },
  ): Promise<void> {
    // A profile lookup can race a revocation. Update only the still-active
    // session and roll back any token writes if authorization has changed.
    const updated = await tx.session.updateMany({
      where: {
        id: sessionId,
        userId: user.id,
        status: SessionStatus.ACTIVE,
        ...(proofDevice ? {
          expiresAt: { gt: new Date() },
          device: { is: { id: proofDevice.id, deviceKey: proofDevice.key, status: DeviceStatus.ACTIVE } },
        } : {}),
        OR: [
          { deviceId: null },
          { device: { is: { status: { not: DeviceStatus.REVOKED } } } },
        ],
        user: {
          deletedAt: null,
          role: user.role,
          status: user.status,
          credentialsChangedAt: user.credentialsChangedAt,
        },
      },
      data: { lastSeenAt: new Date(), ...(expiresAt ? { expiresAt } : {}) },
    });
    if (updated.count !== 1) {
      throw new AppException(ErrorCode.SESSION_EXPIRED, { message: 'Session revoked' });
    }
  }

  private async currentDeviceStatus(userId: string, deviceKey: string | null) {
    if (!deviceKey) {
      return { authorized: false, status: null, reason: 'no-device-header' };
    }
    const device = await this.prisma.device.findUnique({
      where: { userId_deviceKey: { userId, deviceKey } },
      select: { status: true },
    });
    if (!device) return { authorized: false, status: null, reason: 'not-authorized' };
    return {
      authorized: device.status === DeviceStatus.ACTIVE,
      status: device.status,
      reason: device.status === DeviceStatus.ACTIVE ? undefined : 'not-authorized',
    };
  }

  private async revokeFamily(familyId: string, reason: string): Promise<void> {
    const now = new Date();

    const tokens = await this.prisma.refreshToken.findMany({
      where: { familyId, revokedAt: null },
      select: { sessionId: true },
    });
    const sessionIds = [...new Set(tokens.map((t) => t.sessionId))];

    await this.prisma.$transaction([
      this.prisma.refreshToken.updateMany({
        where: { familyId, revokedAt: null },
        data: { revokedAt: now, revokedReason: reason },
      }),
      this.prisma.session.updateMany({
        where: { id: { in: sessionIds }, status: SessionStatus.ACTIVE },
        data: { status: SessionStatus.REVOKED, revokedAt: now, revokedReason: reason },
      }),
    ]);
  }

  // ---------------------------------------------------------------------------
  // Logout & session management
  // ---------------------------------------------------------------------------

  async logout(
    userId: string,
    sessionId: string,
    meta: RequestMeta,
  ): Promise<{ ok: true }> {
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { id: sessionId, userId },
        data: {
          status: SessionStatus.REVOKED,
          revokedAt: now,
          revokedReason: 'User logout',
        },
      }),
      this.prisma.refreshToken.updateMany({
        where: { sessionId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'User logout' },
      }),
      // Free any streaming slot this session was holding, so the student can
      // immediately play on their next login.
      this.prisma.playbackTicket.updateMany({
        where: { sessionId, status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: now },
      }),
      this.prisma.pushToken.updateMany({
        where: { userId, deviceKey: meta.device.deviceKey ?? '__none__' },
        data: { isActive: false },
      }),
    ]);

    return { ok: true };
  }

  async logoutAll(
    userId: string,
    reason = 'User signed out everywhere',
  ): Promise<{ ok: true; sessions: number }> {
    const now = new Date();

    const [sessions] = await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { userId, status: SessionStatus.ACTIVE },
        data: { status: SessionStatus.REVOKED, revokedAt: now, revokedReason: reason },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now, revokedReason: reason },
      }),
      this.prisma.playbackTicket.updateMany({
        where: { userId, status: 'ACTIVE' },
        data: { status: 'REVOKED', releasedAt: now, revokedReason: reason },
      }),
      // Everywhere means everywhere. Revoking the sessions while the push
      // tokens stayed live left every handset still receiving announcements
      // after the account was locked out — which is the case this is used for.
      // Re-login re-registers, so nothing is lost permanently.
      this.prisma.pushToken.updateMany({
        where: { userId, isActive: true },
        data: { isActive: false },
      }),
    ]);

    return { ok: true, sessions: sessions.count };
  }

  /** Session detail for the app's `/auth/session` probe. */
  async describeSession(userId: string, sessionId: string) {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId },
      select: {
        id: true,
        status: true,
        createdAt: true,
        lastSeenAt: true,
        expiresAt: true,
        platform: true,
        appVersion: true,
        device: {
          select: { id: true, name: true, platform: true, status: true, model: true },
        },
      },
    });

    if (!session) throw new AppException(ErrorCode.SESSION_EXPIRED);

    return {
      id: session.id,
      status: session.status,
      createdAt: session.createdAt.toISOString(),
      lastSeenAt: session.lastSeenAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      platform: session.platform,
      appVersion: session.appVersion,
      device: session.device
        ? {
            id: session.device.id,
            name: session.device.name,
            platform: session.device.platform,
            model: session.device.model,
            status: session.device.status,
            authorized: session.device.status === DeviceStatus.ACTIVE,
          }
        : null,
    };
  }

  async listSessions(userId: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, status: SessionStatus.ACTIVE },
      orderBy: { lastSeenAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        lastSeenAt: true,
        ipAddress: true,
        platform: true,
        appVersion: true,
        device: { select: { name: true, model: true, platform: true } },
      },
    });
    return sessions;
  }

  // ---------------------------------------------------------------------------
  // Password change (staff self-service). Students cannot change their own
  // password: an administrator sets it — see UsersService.resetPasswordByAdmin.
  // ---------------------------------------------------------------------------

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    meta: RequestMeta,
  ): Promise<{ ok: true }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, passwordHash: true, role: true },
    });

    // The route is @StaffOnly(); this is the second wall, so the policy holds
    // even if the decorator is ever dropped. Checked before the current
    // password, so the answer says nothing about whether it was right.
    if (user.role === UserRole.STUDENT) {
      throw new AppException(ErrorCode.INSUFFICIENT_ROLE, {
        message: 'Students cannot change their own password; contact the administration',
      });
    }

    const valid = await this.passwords.verify(user.passwordHash, currentPassword);
    if (!valid) {
      throw new AppException(ErrorCode.INVALID_CREDENTIALS, {
        message: 'Current password is incorrect',
        fields: { currentPassword: ['incorrect'] },
      });
    }

    const passwordHash = await this.passwords.hash(newPassword);
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash, credentialsChangedAt: now },
      }),
      // Every session dies, the calling one included: its refresh token is
      // revoked here too, so the caller signs in again with the new password.
      this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'Password changed' },
      }),
      this.prisma.session.updateMany({
        where: { userId, status: SessionStatus.ACTIVE },
        data: {
          status: SessionStatus.REVOKED,
          revokedAt: now,
          revokedReason: 'Password changed',
        },
      }),
    ]);

    await this.audit.record({
      actorId: userId,
      actorRole: user.role,
      action: AuditAction.PASSWORD_RESET,
      entity: 'user',
      entityId: userId,
      ipAddress: meta.ip,
      requestId: meta.requestId,
      note: 'Self-service password change',
    });

    return { ok: true };
  }

  private maskPhone(phone: string): string {
    return phone.length < 7 ? '***' : `${phone.slice(0, 4)}***${phone.slice(-2)}`;
  }
}
