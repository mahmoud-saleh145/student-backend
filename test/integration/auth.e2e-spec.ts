import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AccountStatus, PrismaClient, UserRole } from '@prisma/client';

import { authConfig } from '../../src/config/configuration';
import { UsersService } from '../../src/modules/users/users.service';

import {
  API,
  TEST_PASSWORD,
  bootstrapTestApp,
  createDevice,
  createUser,
  errorCode,
  http,
  login,
  resetDatabase,
  shutdownTestApp,
} from './helpers';

/**
 * Authentication end to end.
 *
 * The cases that matter are the ones where a plausible implementation is
 * subtly wrong: enumeration through timing or error text, refresh tokens that
 * survive rotation, and sessions that outlive a password change.
 */

describe('auth', () => {
  let app: INestApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    ({ app, prisma } = await bootstrapTestApp());
  });

  afterAll(async () => {
    await shutdownTestApp();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  // ---------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------

  describe('POST /auth/register', () => {
    /**
     * Exactly the fields RegisterDto declares — no more, no less.
     *
     * `whitelist: true` + `forbidNonWhitelisted: true` means an extra property
     * is a 400, not a silently-ignored field. An earlier draft of this test
     * sent `confirmPassword` (which the DTO does not have, because the mobile
     * app confirms client-side) and omitted the academic ids, and would have
     * failed on both counts.
     */
    let catalog: {
      universityId: string;
      facultyId: string;
      departmentId: string;
      academicYearId: string;
    };

    beforeEach(async () => {
      const university = await prisma.university.create({
        data: { name: 'Cairo University', nameAr: 'جامعة القاهرة', code: 'CU' },
      });
      const faculty = await prisma.faculty.create({
        data: { universityId: university.id, name: 'Engineering', nameAr: 'الهندسة' },
      });
      const department = await prisma.department.create({
        data: { facultyId: faculty.id, name: 'Computer', nameAr: 'حاسبات' },
      });
      // Years belong to a structure now. This fixture makes its own rather
      // than leaning on the platform row, so the test stays independent of
      // whether the database has been seeded.
      const structure = await prisma.academicStructure.create({
        data: { kind: 'YEAR', scopeKey: `university:${university.id}`, universityId: university.id },
      });
      const year = await prisma.academicYear.create({
        data: { structureId: structure.id, order: 2, name: 'Second Year', nameAr: 'الفرقة الثانية' },
      });
      catalog = {
        universityId: university.id,
        facultyId: faculty.id,
        departmentId: department.id,
        academicYearId: year.id,
      };
    });

    const base = {
      fullName: 'Youssef Ahmed Mahmoud Salem',
      phone: '01099887766',
      password: TEST_PASSWORD,
      gender: 'MALE',
      studyType: 'GENERAL',
    };
    const valid = () => ({ ...base, ...catalog });

    it('creates a student and returns tokens', async () => {
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send(valid())
        .expect(201);

      const data = response.body.data ?? response.body;
      expect(data.user.role).toBe(UserRole.STUDENT);
      expect(data.accessToken).toBeTruthy();
    });

    it('never returns the password hash', async () => {
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send(valid());

      expect(JSON.stringify(response.body)).not.toContain('$argon2');
      expect(JSON.stringify(response.body)).not.toContain('passwordHash');
    });

    it('accepts a four-part name', async () => {
      // Spec §11 requires three-part-or-longer names to work. A naive
      // "first + last" validator breaks the majority of Egyptian legal names.
      await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), fullName: 'Youssef Ahmed Mahmoud Salem El-Sayed' })
        .expect(201);
    });

    it('rejects an unknown property outright rather than ignoring it', async () => {
      // The DTO has no `confirmPassword` — the app confirms client-side. An
      // unrecognised field is refused, which is the same mechanism that stops
      // `role: "MASTER"` riding along on a registration.
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), confirmPassword: TEST_PASSWORD });

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    });

    it('rejects a two-part name', async () => {
      // Egyptian legal names are three parts or more; the DTO enforces it.
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), fullName: 'Youssef Salem' })
        .expect(422);

      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    });

    it('rejects a non-Egyptian phone number', async () => {
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), phone: '+447700900000' })
        .expect(422);

      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    });

    it('rejects a duplicate phone number', async () => {
      await createUser(prisma, { phone: '01099887766' });

      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send(valid());

      expect(errorCode(response.body)).toBe('PHONE_ALREADY_REGISTERED');
    });

    it('strips an attempt to self-assign a privileged role', async () => {
      // The validation pipe whitelists DTO fields; `role` is not one of them,
      // so this is rejected outright rather than silently ignored.
      const response = await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), role: 'MASTER' });

      expect(response.status).toBeGreaterThanOrEqual(400);

      const created = await prisma.user.findUnique({ where: { phone: base.phone } });
      expect(created?.role ?? UserRole.STUDENT).toBe(UserRole.STUDENT);
    });

    it('never creates a MASTER through any registration payload', async () => {
      await http(app)
        .post(`${API}/auth/register`)
        .set('X-Device-Id', 'reg-device')
        .send({ ...valid(), role: UserRole.MASTER });

      const masters = await prisma.user.count({ where: { role: UserRole.MASTER } });
      expect(masters).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Login
  // ---------------------------------------------------------------------------

  describe('POST /auth/login', () => {
    it('signs in an active student', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);
      expect(session.accessToken).toBeTruthy();
    });

    it('returns the same error for a wrong password and an unknown phone', async () => {
      // Distinguishable errors turn the login endpoint into an account
      // enumeration oracle.
      const user = await createUser(prisma);

      const wrongPassword = await http(app)
        .post(`${API}/auth/login`)
        .set('X-Device-Id', 'd1')
        .send({ phone: user.phone, password: 'WrongPassword123!' });

      const unknownPhone = await http(app)
        .post(`${API}/auth/login`)
        .set('X-Device-Id', 'd1')
        .send({ phone: '01055554444', password: TEST_PASSWORD });

      expect(errorCode(wrongPassword.body)).toBe('INVALID_CREDENTIALS');
      expect(errorCode(unknownPhone.body)).toBe('INVALID_CREDENTIALS');
      expect(wrongPassword.status).toBe(unknownPhone.status);
    });

    it('refuses a disabled account with a distinct, actionable code', async () => {
      const user = await createUser(prisma, { status: AccountStatus.DISABLED });

      const response = await http(app)
        .post(`${API}/auth/login`)
        .set('X-Device-Id', 'd1')
        .send({ phone: user.phone, password: TEST_PASSWORD });

      expect(errorCode(response.body)).toBe('ACCOUNT_DISABLED');
    });

    /**
     * Spec §39/§40. A student with a new phone must still be able to sign in,
     * because the "request a device change" screen is behind authentication.
     * Only protected content is refused.
     */
    it('allows login from an unrecognised device', async () => {
      const user = await createUser(prisma);
      await login(app, user.phone, 'device-a');

      const second = await http(app)
        .post(`${API}/auth/login`)
        .set('X-Device-Id', 'device-b')
        .send({ phone: user.phone, password: TEST_PASSWORD });

      expect(second.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // Tokens
  // ---------------------------------------------------------------------------

  describe('POST /auth/refresh', () => {
    it('recovers one committed successor after interruptions at 53, 60.8 and 78.3 seconds', async () => {
      const user = await createUser(prisma);
      const deviceKey = 'test-recovery-device';
      const enrolledDevice = await createDevice(prisma, user.id, deviceKey);
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');
      const flag = process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
      let loginBody: { refreshToken: string; refreshRecovery: boolean };
      try {
        process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = 'true';
        const reply = await http(app).post(API + '/auth/login')
          .set('X-Device-Id', deviceKey).set('X-Device-Platform', 'ios')
          .set('X-Refresh-Recovery-Key', pub)
          .send({ phone: user.phone, password: TEST_PASSWORD }).expect(200);
        loginBody = reply.body.data ?? reply.body;
      } finally {
        if (flag === undefined) delete process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
        else process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = flag;
      }
      expect(loginBody.refreshRecovery).toBe(true);
      const cfg = authConfig();
      await expect(app.get(JwtService).verifyAsync(loginBody.refreshToken, {
        secret: cfg.refreshSecret, issuer: cfg.issuer, audience: cfg.audience,
      })).rejects.toThrow();
      const operation = randomBytes(16).toString('hex');
      const tokenHash = createHash('sha256').update(loginBody.refreshToken).digest('hex');
      const attempt = (refreshToken = loginBody.refreshToken, refreshOperation = operation) => {
        const nonce = randomBytes(16).toString('hex');
        const timestamp = Math.floor(Date.now() / 1000);
        const requestTokenHash = createHash('sha256').update(refreshToken).digest('hex');
        const message = ['student-center:refresh:v1', requestTokenHash, refreshOperation, nonce, timestamp].join('\n');
        const signature = sign(null, Buffer.from(message), privateKey).toString('hex');
        return http(app).post(API + '/auth/refresh')
          .set('X-Device-Id', deviceKey).set('X-Device-Platform', 'ios')
          .set('X-Refresh-Recovery-Proof', [refreshOperation, nonce, timestamp, signature].join('.'))
          .send({ refreshToken });
      };
      // Two sends can arrive close together even when the client never receives its first result.
      const [committed, concurrent] = await Promise.all([attempt().expect(200), attempt().expect(200)]);
      const issued = (committed.body.data ?? committed.body).refreshToken as string;
      expect((concurrent.body.data ?? concurrent.body).refreshToken).toBe(issued);
      expect(issued).toBeTruthy();
      const predecessor = await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash } });
      const rotationAt = predecessor.usedAt!.getTime();
      const clock = jest.spyOn(Date, 'now');
      try {
        for (const delay of [53_000, 60_800, 78_300]) {
          clock.mockReturnValue(rotationAt + delay);
          const result = await attempt().expect(200);
          expect((result.body.data ?? result.body).refreshToken).toBe(issued);
        }
        expect(await prisma.session.count({ where: { userId: user.id, status: 'ACTIVE' } })).toBe(1);
        expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(2);
        clock.mockReturnValue(rotationAt + 301_000);
        await attempt().expect(401);
      } finally {
        clock.mockRestore();
      }
      // Once the client advances the successor, even a fresh valid proof for
      // the original operation must never return the now-spent successor.
      const nextOperation = randomBytes(16).toString('hex');
      await attempt(issued, nextOperation).expect(200);
      await attempt().expect(401);

      await prisma.device.update({ where: { id: enrolledDevice.id }, data: { status: 'REVOKED' } });
      await attempt(issued, nextOperation).expect(401);
      await prisma.device.update({ where: { id: enrolledDevice.id }, data: { status: 'ACTIVE' } });
      await prisma.session.update({ where: { id: predecessor.sessionId }, data: { status: 'REVOKED' } });
      await attempt(issued, nextOperation).expect(401);
    });

    describe('with an enrolled recovery key', () => {
      const bodyOf = (res: { body: any }) => res.body.data ?? res.body;

      async function enrol(enabled = 'true') {
        const user = await createUser(prisma);
        const deviceKey = `device-${randomBytes(6).toString('hex')}`;
        await createDevice(prisma, user.id, deviceKey);
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');
        const signIn = async (flag = enabled) => {
          const before = process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
          process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = flag;
          try {
            const res = await http(app).post(API + '/auth/login')
              .set('X-Device-Id', deviceKey).set('X-Device-Platform', 'android')
              .set('X-Refresh-Recovery-Key', pub)
              .send({ phone: user.phone, password: TEST_PASSWORD }).expect(200);
            return bodyOf(res) as { refreshToken: string; refreshRecovery?: true };
          } finally {
            if (before === undefined) delete process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
            else process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = before;
          }
        };
        const operation = randomBytes(16).toString('hex');
        const prove = (refreshToken: string, skewSeconds = 0, op = operation, signer = privateKey) => {
          const nonce = randomBytes(16).toString('hex');
          const at = Math.floor(Date.now() / 1000) + skewSeconds;
          const hash = createHash('sha256').update(refreshToken).digest('hex');
          const message = ['student-center:refresh:v1', hash, op, nonce, at].join('\n');
          return [op, nonce, at, sign(null, Buffer.from(message), signer).toString('hex')].join('.');
        };
        const send = (refreshToken: string, proof?: string, device = deviceKey) => {
          const req = http(app).post(API + '/auth/refresh')
            .set('X-Device-Id', device).set('X-Device-Platform', 'android');
          if (proof) req.set('X-Refresh-Recovery-Proof', proof);
          return req.send({ refreshToken });
        };
        const active = () => prisma.session.count({ where: { userId: user.id, status: 'ACTIVE' } });
        return { user, deviceKey, signIn, prove, send, active };
      }

      it.each([-3600, -31, 45, 3600])(
        'asks a phone whose clock is %i s out to sign again, then rotates normally',
        async (skew) => {
          const { signIn, prove, send, active } = await enrol();
          const { refreshToken } = await signIn();

          const refused = await send(refreshToken, prove(refreshToken, skew)).expect(409);
          expect(refused.body.code).toBe('REFRESH_PROOF_RETRY');
          expect(JSON.stringify(refused.body)).not.toContain('eyJ');
          // The envelope's own timestamp is what the client corrects itself from.
          expect(Math.abs(Date.parse(refused.body.timestamp) - Date.now())).toBeLessThan(5_000);
          // Refusing changed nothing: the token is unspent and the session lives.
          const row = await prisma.refreshToken.findFirstOrThrow({
            where: { tokenHash: createHash('sha256').update(refreshToken).digest('hex') },
          });
          expect(row).toMatchObject({ usedAt: null, revokedAt: null });
          expect(await active()).toBe(1);

          const ok = await send(refreshToken, prove(refreshToken)).expect(200);
          expect(bodyOf(ok).refreshToken).toBeTruthy();
        },
      );

      it('recovers a lost reply even when the retry is first signed with a wrong clock', async () => {
        const { signIn, prove, send, active } = await enrol();
        const { refreshToken } = await signIn();
        const lost = await send(refreshToken, prove(refreshToken)).expect(200);
        // Past the bearer-only grace, where a spent token used to end the session.
        await prisma.refreshToken.updateMany({
          where: { tokenHash: createHash('sha256').update(refreshToken).digest('hex') },
          data: { recoveryUntil: new Date(Date.now() + 60_000) },
        });
        await send(refreshToken, prove(refreshToken, 7200)).expect(409);
        const again = await send(refreshToken, prove(refreshToken)).expect(200);
        expect(bodyOf(again).refreshToken).toBe(bodyOf(lost).refreshToken);
        expect(await active()).toBe(1);
      });

      it('gives a resent copy of the same request no credentials, and does not end the session', async () => {
        const { signIn, prove, send, active } = await enrol();
        const { refreshToken } = await signIn();
        const proof = prove(refreshToken);
        const first = await send(refreshToken, proof).expect(200);
        for (let i = 0; i < 2; i += 1) {
          const replay = await send(refreshToken, proof).expect(409);
          expect(replay.body.code).toBe('REFRESH_PROOF_RETRY');
          expect(JSON.stringify(replay.body)).not.toContain('eyJ');
        }
        expect(await active()).toBe(1);
        const fresh = await send(refreshToken, prove(refreshToken)).expect(200);
        expect(bodyOf(fresh).refreshToken).toBe(bodyOf(first).refreshToken);
      });

      it('lets one of several simultaneous copies through and creates one successor', async () => {
        const { user, signIn, prove, send, active } = await enrol();
        const { refreshToken } = await signIn();
        const proof = prove(refreshToken);
        const copies = await Promise.all([1, 2, 3, 4].map(() => send(refreshToken, proof)));
        expect(copies.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
        const distinct = await Promise.all(
          [1, 2, 3, 4].map(() => send(refreshToken, prove(refreshToken)).expect(200)),
        );
        const issued = new Set(distinct.map((r) => bodyOf(r).refreshToken));
        expect(issued.size).toBe(1);
        expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(2);
        expect(await active()).toBe(1);
      });

      it('still refuses a wrong key, a wrong device, a missing proof and a revoked session', async () => {
        const { user, signIn, prove, send } = await enrol();
        const { refreshToken } = await signIn();
        const thief = generateKeyPairSync('ed25519').privateKey;
        for (const skew of [0, 3600]) {
          await send(refreshToken, prove(refreshToken, skew, 'd'.repeat(32), thief)).expect(401);
          await send(refreshToken, prove(refreshToken, skew), 'another-phone').expect(401);
        }
        await send(refreshToken).expect(401);
        await prisma.refreshToken.updateMany({
          where: { userId: user.id }, data: { revokedAt: new Date() },
        });
        await send(refreshToken, prove(refreshToken, 3600)).expect(401);
        await send(refreshToken, prove(refreshToken)).expect(401);
      });

      it('treats a second operation on one token as a copied credential and revokes the family', async () => {
        const { user, signIn, prove, send } = await enrol();
        const { refreshToken } = await signIn();
        const taken = bodyOf(await send(refreshToken, prove(refreshToken)).expect(200)).refreshToken as string;
        // The app persists one operation per token, so only a copy makes another.
        await send(refreshToken, prove(refreshToken, 0, 'e'.repeat(32))).expect(401);
        await send(taken, prove(taken, 0, 'f'.repeat(32))).expect(401);
        expect(
          await prisma.securityEvent.count({
            where: { userId: user.id, type: 'TOKEN_REUSE', severity: 'CRITICAL' },
          }),
        ).toBe(1);
      });

      it('keeps bearer sessions working, and enrols at the next sign-in on the same device', async () => {
        const { user, deviceKey, signIn, prove, send, active } = await enrol();
        // Signed in before the feature was switched on (or on Build 12).
        const old = await signIn('false');
        expect(old.refreshRecovery).toBeUndefined();
        const next = bodyOf(await send(old.refreshToken).expect(200)).refreshToken as string;
        // Switching enrolment on does not touch that session.
        const before = process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
        process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = 'true';
        try {
          const after = bodyOf(await send(next).expect(200)).refreshToken as string;
          await send(after).expect(200);
        } finally {
          if (before === undefined) delete process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED;
          else process.env.REFRESH_RECOVERY_ENROLLMENT_ENABLED = before;
        }
        expect(await active()).toBeGreaterThanOrEqual(1);

        const bound = await signIn('true');
        expect(bound.refreshRecovery).toBe(true);
        const devices = await prisma.device.findMany({ where: { userId: user.id } });
        expect(devices).toHaveLength(1);
        expect(devices[0]).toMatchObject({ deviceKey, status: 'ACTIVE' });

        // Switching enrolment off again strands nobody who already enrolled.
        await send(bound.refreshToken, prove(bound.refreshToken)).expect(200);
      });
    });

    it('leaves the predecessor usable when profile preparation fails', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);
      const profile = jest.spyOn(app.get(UsersService), 'toPublicUser')
        .mockRejectedValueOnce(new Error('profile database temporarily unavailable'));
      const refresh = () =>
        http(app).post(`${API}/auth/refresh`).set('X-Device-Id', 'test-device-key')
          .send({ refreshToken: session.refreshToken });

      try {
        await refresh().expect(500);
      } finally {
        profile.mockRestore();
      }

      expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(1);
      expect(await prisma.refreshToken.count({
        where: { userId: user.id, usedAt: null, revokedAt: null },
      })).toBe(1);
      await refresh().expect(200);
    });

    it('does not issue a successor to a session bound to a revoked device', async () => {
      const user = await createUser(prisma);
      const device = await createDevice(prisma, user.id);
      const session = await login(app, user.phone);
      await prisma.session.updateMany({
        where: { userId: user.id },
        data: { deviceId: device.id },
      });
      await prisma.device.update({ where: { id: device.id }, data: { status: 'REVOKED' } });

      await http(app).post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'test-device-key')
        .send({ refreshToken: session.refreshToken })
        .expect(401);

      expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(1);
    });

    it('rotates the refresh token', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      const response = await http(app)
        .post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'test-device-key')
        .send({ refreshToken: session.refreshToken })
        .expect(200);

      const data = response.body.data ?? response.body;
      expect(data.refreshToken).not.toBe(session.refreshToken);
    });

    /**
     * Reuse detection. Presenting a refresh token that has already been
     * exchanged means either a replay or a stolen token; either way the whole
     * family is revoked, so the attacker and the victim are both signed out
     * and the victim notices.
     */
    it('revokes the whole family when a rotated token is replayed', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      await http(app)
        .post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'test-device-key')
        .send({ refreshToken: session.refreshToken })
        .expect(200);

      // A reuse within `refreshReuseGraceSeconds` of the rotation is answered
      // as an idempotent retry (two tabs refreshing at once), by design — see
      // AuthService.refresh and test/unit/auth-session-lifetime.spec.ts. A
      // replay is a reuse AFTER that window, so move the rotation back past it.
      const grace = authConfig().refreshReuseGraceSeconds;
      await prisma.refreshToken.updateMany({
        where: { userId: user.id, usedAt: { not: null } },
        data: { usedAt: new Date(Date.now() - (grace + 5) * 1000) },
      });

      // Replay the original.
      const replay = await http(app)
        .post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'test-device-key')
        .send({ refreshToken: session.refreshToken });

      expect(replay.status).toBe(401);

      const live = await prisma.session.count({
        where: { userId: user.id, status: 'ACTIVE' },
      });
      expect(live).toBe(0);
    });

    it('rejects a syntactically valid but unknown token', async () => {
      // A well-formed JWT (it passes RefreshDto's @IsJWT) that this API never
      // issued: signed with a secret that is not the refresh secret.
      const forged = new JwtService().sign(
        { sub: 'usr_unknown', sid: 'ses_unknown', fam: 'fam_unknown', jti: 'jti_unknown' },
        { secret: 'not-the-refresh-secret-but-long-enough-0001', expiresIn: '1h' },
      );

      const response = await http(app)
        .post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'd1')
        .send({ refreshToken: forged });

      expect(response.status).toBe(401);
      expect(errorCode(response.body)).toBe('SESSION_EXPIRED');
    });

    it('rejects a malformed token before looking anything up', async () => {
      const response = await http(app)
        .post(`${API}/auth/refresh`)
        .set('X-Device-Id', 'd1')
        .send({ refreshToken: 'not.a.real.token' });

      expect(response.status).toBe(422);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    });
  });

  describe('access token checks on every request', () => {
    it('rejects a token whose session was revoked', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      await prisma.session.updateMany({
        where: { userId: user.id },
        data: { status: 'REVOKED', revokedAt: new Date() },
      });

      // The token is still cryptographically valid; the session check is what
      // makes revocation take effect within one request.
      const response = await http(app).get(`${API}/profile`).set(session.headers);
      expect(response.status).toBe(401);
    });

    it('rejects a token issued before a password change', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      await prisma.user.update({
        where: { id: user.id },
        data: { credentialsChangedAt: new Date(Date.now() + 1000) },
      });

      const response = await http(app).get(`${API}/profile`).set(session.headers);
      expect(response.status).toBe(401);
    });

    it('rejects a token for an account suspended mid-session', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      await prisma.user.update({
        where: { id: user.id },
        data: { status: AccountStatus.SUSPENDED },
      });

      const response = await http(app).get(`${API}/profile`).set(session.headers);
      expect(response.status).toBeGreaterThanOrEqual(401);
    });
  });

  describe('POST /auth/logout', () => {
    it('ends the session so the access token stops working', async () => {
      const user = await createUser(prisma);
      const session = await login(app, user.phone);

      await http(app).post(`${API}/auth/logout`).set(session.headers).expect(200);

      const after = await http(app).get(`${API}/profile`).set(session.headers);
      expect(after.status).toBe(401);
    });
  });
});
