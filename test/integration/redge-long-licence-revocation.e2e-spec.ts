import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';

import { PlaybackService } from '../../src/modules/playback/playback.service';
import { createRedgeEdgeVerifier } from '../../src/modules/playback/redge-edge-verifier';
import { RedisService } from '../../src/redis/redis.service';

import { API, bootstrapTestApp, createCourse, createUser, enroll, http, login, shutdownTestApp } from './helpers';

/**
 * A 60-minute Widevine licence must not outlive authorization for MEDIA.
 *
 * The licence only lets the CDM decrypt what it already has; every DASH
 * segment is fetched through the media edge, which asks the API on each
 * segment whether the grant is still live. These tests issue a licence with
 * REDGE_LICENSE_DURATION_SECONDS=3600 (asserting Redge is asked for 3600 s
 * while the ticket has ~300 s left), then revoke authorization in each way
 * production can, and assert that:
 *   - the very next segment check is refused (live: false -> Worker 403),
 *   - a new licence is refused before any request reaches Redge,
 *   - the outstanding long licence changes neither.
 * Revocations are applied to the same rows the admin and auth paths write.
 */
describe('Redge 60-minute licence vs. revocation (PostgreSQL + Redis)', () => {
  const SECRET = 'edge-liveness-fixture-secret-at-least-32-bytes';
  const ROUTE = '/api/v1/playback/redge/edge-state';
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0';

  afterEach(() => jest.restoreAllMocks());
  afterAll(shutdownTestApp);

  async function fixture(settings: Record<string, string> = { REDGE_LICENSE_DURATION_SECONDS: '3600' }) {
    const { app, prisma } = await bootstrapTestApp();
    const config = app.get(ConfigService);
    const originalGet = config.get.bind(config);
    const fixtureConfig: Record<string, string> = {
      REDGE_WIDEVINE_ENABLED: 'true',
      REDGE_ROLLOUT_READY: 'true',
      REDGE_WIDEVINE_AUTH_CODE: 'fixture-only',
      REDGE_KEY_ROOT_R1: Buffer.alloc(32).toString('base64url'),
      ...settings,
    };
    jest.spyOn(config, 'get').mockImplementation((key: string, ...args: unknown[]) =>
      fixtureConfig[key] ?? Reflect.apply(originalGet, config, [key, ...args]),
    );
    const phone = () => '010' + randomInt(10_000_000, 99_999_999);
    const teacher = await createUser(prisma, { role: UserRole.TEACHER, phone: phone() });
    const student = await createUser(prisma, { role: UserRole.STUDENT, phone: phone() });
    const course = await createCourse(prisma, {
      teacherId: teacher.id, sections: [{ title: 'Public Sintel fixture', lessons: 1 }],
    });
    const lesson = course.sections[0].lessons[0];
    const videoId = lesson.video!.id;
    const generationId = 'fixture-' + videoId;
    const enrollment = await enroll(prisma, student.id, course.id);
    const video = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
    await prisma.redgeDashAsset.create({
      data: {
        id: generationId, videoId, rootId: 'r1', sourceKey: video.sourceKey, status: 'READY', heights: [480, 720],
        objectPrefix: `dash/${videoId}/${generationId}`, publishedAt: new Date(),
      },
    });
    const { headers } = await login(app, student.phone, 'redge-long-licence-web-' + randomInt(1e6), 'web');
    const issued = await http(app).post(`${API}/playback/videos/${videoId}/ticket`).set(headers).set('User-Agent', UA)
      .send({ platform: 'web', delivery: 'auto', lessonId: lesson.id }).expect(200);
    const ticketId = issued.body.data.ticketId as string;

    // Redge is never contacted for real: capture what WOULD be sent.
    const sent: { url: string; body: { policy_overrides?: { license_duration_seconds?: number } } }[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ payload: Buffer.from('fixture-licence').toString('base64') }));
    });
    const licence = (id: string) => http(app).post(`${API}/playback/tickets/${id}/widevine`).set(headers)
      .send({ videoId, kind: 'license', payload: randomBytes(64).toString('base64') });

    const verify = createRedgeEdgeVerifier(SECRET, ROUTE, 64, prisma, app.get(PlaybackService), app.get(RedisService));
    /** Exactly what the media Worker sends for one segment of this grant. */
    const segment = async (id: string) => {
      const t = await prisma.playbackTicket.findUniqueOrThrow({ where: { id } });
      const query = new URLSearchParams({
        ticket: t.id, uid: t.userId, sid: t.sessionId!, did: t.deviceId!, video: t.videoId,
        generation: t.redgeAssetId!, nonce: randomUUID(), ts: String(Date.now()),
      }).toString();
      const path = ROUTE + '?' + query;
      const started = performance.now();
      const result = await verify(path, createHmac('sha256', SECRET).update(path).digest('base64url'));
      return { ...result, ms: performance.now() - started };
    };
    const heartbeat = (id: string) => http(app).post(`${API}/playback/tickets/${id}/heartbeat`).set(headers)
      .send({ positionSeconds: 240, watchedDeltaSeconds: 30 });
    return { app, prisma, student, enrollment, videoId, ticketId, licence, segment, heartbeat, sent, fixtureConfig };
  }

  async function startWithLongLicence() {
    const f = await fixture();
    await f.licence(f.ticketId).expect(200);
    const ticket = await f.prisma.playbackTicket.findUniqueOrThrow({ where: { id: f.ticketId } });
    const ticketLeft = (ticket.expiresAt.getTime() - Date.now()) / 1000;
    expect(ticketLeft).toBeLessThanOrEqual(300);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].body.policy_overrides?.license_duration_seconds).toBe(3600);
    expect(await f.segment(f.ticketId)).toMatchObject({ status: 200, live: true });
    return f;
  }

  const revocations: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>][] = [
    ['account disabled', (f) => f.prisma.user.update({ where: { id: f.student.id }, data: { status: 'DISABLED' } })],
    ['account suspended', (f) => f.prisma.user.update({ where: { id: f.student.id }, data: { status: 'SUSPENDED' } })],
    ['enrollment revoked', (f) => f.prisma.enrollment.update({ where: { id: f.enrollment.id }, data: { state: 'REVOKED' } })],
    ['enrollment expired', (f) => f.prisma.enrollment.update({
      where: { id: f.enrollment.id }, data: { accessEndsAt: new Date(Date.now() - 1000) },
    })],
    ['device revoked', async (f) => {
      const t = await f.prisma.playbackTicket.findUniqueOrThrow({ where: { id: f.ticketId } });
      return f.prisma.device.update({ where: { id: t.deviceId! }, data: { status: 'REVOKED' } });
    }],
    ['session terminated', async (f) => {
      const t = await f.prisma.playbackTicket.findUniqueOrThrow({ where: { id: f.ticketId } });
      return f.prisma.session.update({ where: { id: t.sessionId! }, data: { status: 'REVOKED' } });
    }],
    ['playback ticket revoked (capture / admin stop)', (f) => f.prisma.playbackTicket.update({
      where: { id: f.ticketId }, data: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'fixture' },
    })],
  ];

  it.each(revocations)('%s: the next segment and any new licence are refused despite a live 60-minute licence', async (_name, revoke) => {
    const f = await startWithLongLicence();
    await revoke(f);
    const refused = await f.segment(f.ticketId);
    // The Worker serves a segment ONLY on { status: 200, live: true }. A clear
    // live:false becomes 403; any other status (e.g. the 503 an expired
    // enrollment produces today) is refused as 503 ticket_unverifiable.
    expect(refused.status === 200 && refused.live === true).toBe(false);
    expect(refused.ms).toBeLessThan(2000);
    const before = f.sent.length;
    const again = await f.licence(f.ticketId);
    expect([401, 403, 410]).toContain(again.status);
    expect(f.sent).toHaveLength(before);
    console.log(`[revocation] ${_name}: refused on the first segment check after revocation (edge status ${refused.status}, live ${refused.live}, ${refused.ms.toFixed(0)} ms)`);
  });

  it('rotates the ticket with no licence request and no new counted play, and media follows the successor', async () => {
    const f = await startWithLongLicence();
    const plays = await f.prisma.videoPlay.count({ where: { userId: f.student.id, videoId: f.videoId } });
    let current = f.ticketId;
    for (let i = 0; i < 3; i++) {
      await f.prisma.playbackTicket.update({ where: { id: current }, data: { expiresAt: new Date(Date.now() + 50_000) } });
      const reply = await f.heartbeat(current).expect(200);
      const next = reply.body.data.ticket.ticketId as string;
      expect(next).not.toBe(current);
      expect(await f.segment(next)).toMatchObject({ live: true });
      current = next;
    }
    expect(f.sent).toHaveLength(1);
    expect(await f.prisma.videoPlay.count({ where: { userId: f.student.id, videoId: f.videoId } })).toBe(plays);
    // Revoking the CURRENT ticket also ends the predecessor's hand-off window.
    await f.prisma.playbackTicket.update({ where: { id: current }, data: { status: 'REVOKED', revokedAt: new Date() } });
    expect(await f.segment(current)).toMatchObject({ live: false });
  });

  it('keeps the ticket-bound lifetime when the setting is unset, and honours the allowlist', async () => {
    const unset = await fixture({});
    await unset.licence(unset.ticketId).expect(200);
    expect(unset.sent[0].body.policy_overrides?.license_duration_seconds).toBeLessThanOrEqual(300);
    jest.restoreAllMocks();
    const other = await fixture({ REDGE_LICENSE_DURATION_SECONDS: '3600', REDGE_LICENSE_DURATION_USER_IDS: 'someone-else' });
    await other.licence(other.ticketId).expect(200);
    expect(other.sent[0].body.policy_overrides?.license_duration_seconds).toBeLessThanOrEqual(300);
    jest.restoreAllMocks();
    const listed = await fixture({ REDGE_LICENSE_DURATION_SECONDS: '3600' });
    listed.fixtureConfig.REDGE_LICENSE_DURATION_USER_IDS = 'someone-else,' + listed.student.id;
    await listed.licence(listed.ticketId).expect(200);
    expect(listed.sent[0].body.policy_overrides?.license_duration_seconds).toBe(3600);
  });
});
