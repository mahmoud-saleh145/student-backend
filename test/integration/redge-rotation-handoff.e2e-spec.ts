import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';

import type { PrismaClient } from '@prisma/client';
import { PlaybackService } from '../../src/modules/playback/playback.service';
import { createRedgeEdgeVerifier } from '../../src/modules/playback/redge-edge-verifier';
import { RedisService } from '../../src/redis/redis.service';

import { API, bootstrapTestApp, createCourse, createUser, enroll, http, login, shutdownTestApp } from './helpers';

/**
 * The media edge asks the API "is this grant still live?" on every encrypted
 * DASH segment. A heartbeat rotation hands the player a successor ticket, but
 * segment requests already in flight still carry the predecessor's signed URL,
 * so the predecessor must stay live for the whole hand-off - including the
 * moment between "predecessor released" and "successor written".
 *
 * Production (2026-12-12) measured that moment at 278-554 ms on every rotation,
 * and a 720p segment on a predecessor with ~52 s of signature left was refused
 * with 403 during the same rotation.
 */
describe('Redge ticket rotation hand-off at the media edge', () => {
  const SECRET = 'edge-liveness-fixture-secret-at-least-32-bytes';
  const ROUTE = '/api/v1/playback/redge/edge-state';

  afterEach(() => jest.restoreAllMocks());
  afterAll(shutdownTestApp);

  async function fixture() {
    const { app, prisma } = await bootstrapTestApp();
    const config = app.get(ConfigService);
    const originalGet = config.get.bind(config);
    const fixtureConfig: Record<string, string> = {
      REDGE_WIDEVINE_ENABLED: 'true',
      REDGE_ROLLOUT_READY: 'true',
      REDGE_WIDEVINE_AUTH_CODE: 'fixture-only',
      REDGE_KEY_ROOT_R1: Buffer.alloc(32).toString('base64url'),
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
    await enroll(prisma, student.id, course.id);
    const video = await prisma.video.findUniqueOrThrow({ where: { id: videoId } });
    await prisma.redgeDashAsset.create({
      data: {
        id: generationId, videoId, rootId: 'r1', sourceKey: video.sourceKey, status: 'READY', heights: [480, 720],
        objectPrefix: `dash/${videoId}/${generationId}`, publishedAt: new Date(),
      },
    });
    const { headers } = await login(app, student.phone, 'redge-rotation-web', 'web');
    const first = await http(app).post(`${API}/playback/videos/${videoId}/ticket`).set(headers)
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0')
      .send({ platform: 'web', delivery: 'auto', lessonId: lesson.id }).expect(200);
    const ticketId = first.body.data.ticketId as string;
    // Inside the rotation threshold (two heartbeats), with the signature still valid.
    await prisma.playbackTicket.update({ where: { id: ticketId }, data: { expiresAt: new Date(Date.now() + 52_000) } });

    const verify = createRedgeEdgeVerifier(SECRET, ROUTE, 64, prisma, app.get(PlaybackService), app.get(RedisService));
    // Exactly what the media Worker sends for a segment of this grant.
    const edge = async (id: string) => {
      const t = await prisma.playbackTicket.findUniqueOrThrow({ where: { id } });
      const query = new URLSearchParams({
        ticket: t.id, uid: t.userId, sid: t.sessionId!, did: t.deviceId!, video: t.videoId,
        generation: t.redgeAssetId!, nonce: randomUUID(), ts: String(Date.now()),
      }).toString();
      const path = ROUTE + '?' + query;
      return verify(path, createHmac('sha256', SECRET).update(path).digest('base64url'));
    };
    const heartbeat = (id: string) => http(app).post(`${API}/playback/tickets/${id}/heartbeat`).set(headers)
      .send({ positionSeconds: 240, watchedDeltaSeconds: 30 });
    return { app, prisma, ticketId, edge, heartbeat };
  }

  /**
   * Holds the rotation at the point where the successor is being minted (its
   * watch-progress lookup runs just before the row is written) and asks the
   * edge about the predecessor from there - the request that lands mid-rotation.
   */
  function duringMint(prisma: PrismaClient, probe: () => Promise<unknown>) {
    const original = prisma.watchProgress.findUnique.bind(prisma.watchProgress);
    const seen: unknown[] = [];
    jest.spyOn(prisma.watchProgress, 'findUnique').mockImplementation((async (args: never) => {
      seen.push(await probe());
      return original(args);
    }) as never);
    return seen;
  }

  it('keeps the predecessor live for media while the successor is being minted, and after', async () => {
    const { prisma, ticketId, edge, heartbeat } = await fixture();
    expect(await edge(ticketId)).toEqual({ status: 200, live: true });

    const midRotation = duringMint(prisma, () => edge(ticketId));
    const response = await heartbeat(ticketId).expect(200);
    const successorId = response.body.data.ticket.ticketId as string;
    expect(successorId).toBeTruthy();
    expect(successorId).not.toBe(ticketId);

    expect(midRotation).toEqual([{ status: 200, live: true }]);
    // The hand-off after the rotation committed, and the successor itself.
    expect(await edge(ticketId)).toEqual({ status: 200, live: true });
    expect(await edge(successorId)).toEqual({ status: 200, live: true });

    const [predecessor, successor] = await Promise.all([
      prisma.playbackTicket.findUniqueOrThrow({ where: { id: ticketId } }),
      prisma.playbackTicket.findUniqueOrThrow({ where: { id: successorId } }),
    ]);
    expect(predecessor.status).toBe('RELEASED');
    expect(successor).toMatchObject({ status: 'ACTIVE', rotatedFromId: ticketId, playId: predecessor.playId });
  });

  it('never refuses the current grant across repeated rotations under continuous segment probes, and still refuses revoked or expired grants', async () => {
    const { prisma, ticketId, edge, heartbeat } = await fixture();
    const chain = [ticketId];
    const denials: string[] = [];
    let probes = 0;
    let running = true;
    // A segment fetch roughly every 15 ms on whichever grant the player holds:
    // the newest one, and the one before it while its hand-off lasts.
    const prober = (async () => {
      while (running) {
        const ids = chain.slice(-2);
        const answers = await Promise.all(ids.map((id) => edge(id)));
        answers.forEach((answer, i) => {
          // Locally, rotations are milliseconds apart (minutes in production),
          // so a second rotation can finish while this probe is in flight. A
          // grant two rotations old is correctly dead; only the two newest
          // grants at answer time are ones the player can still hold.
          if (!answer.live && chain.indexOf(ids[i]) >= chain.length - 2) denials.push(ids[i]);
        });
        probes += ids.length;
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    // ...and, deterministically, one on the predecessor inside every mint.
    const midRotation = duringMint(prisma, () => edge(chain[chain.length - 1]));
    try {
      for (let i = 0; i < 3; i++) {
        const current = chain[chain.length - 1];
        await prisma.playbackTicket.update({ where: { id: current }, data: { expiresAt: new Date(Date.now() + 52_000) } });
        const response = await heartbeat(current).expect(200);
        chain.push(response.body.data.ticket.ticketId as string);
      }
    } finally {
      running = false;
      await prober;
    }
    expect(midRotation).toEqual(Array(3).fill({ status: 200, live: true }));
    expect(probes).toBeGreaterThan(0);
    expect(denials).toEqual([]);

    const tickets = await prisma.playbackTicket.findMany({ where: { id: { in: chain } } });
    expect(new Set(tickets.map((t: { playId: string | null }) => t.playId)).size).toBe(1);
    expect(await prisma.videoPlay.count({ where: { id: tickets[0].playId! } })).toBe(1);

    const last = chain[chain.length - 1];
    // Expired signature window on the grant itself.
    await prisma.playbackTicket.update({ where: { id: last }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    expect(await edge(last)).toEqual({ status: 200, live: false });
    await prisma.playbackTicket.update({ where: { id: last }, data: { expiresAt: new Date(Date.now() + 60_000) } });
    expect(await edge(last)).toEqual({ status: 200, live: true });
    // A revoked session stops media at once, for the live grant and the hand-off.
    await prisma.session.update({ where: { id: tickets[0].sessionId! }, data: { status: 'REVOKED' } });
    expect(await edge(last)).toEqual({ status: 200, live: false });
    expect(await edge(chain[chain.length - 2])).toEqual({ status: 200, live: false });
  });

  it('leaves the live grant intact when minting the successor fails, so the next beat can rotate', async () => {
    const { prisma, ticketId, edge, heartbeat } = await fixture();
    const plays = await prisma.videoPlay.count();

    jest.spyOn(prisma.watchProgress, 'findUnique').mockRejectedValueOnce(new Error('connection reset'));
    await heartbeat(ticketId).expect(500);

    expect((await prisma.playbackTicket.findUniqueOrThrow({ where: { id: ticketId } })).status).toBe('ACTIVE');
    expect(await edge(ticketId)).toEqual({ status: 200, live: true });

    const retry = await heartbeat(ticketId).expect(200);
    const successorId = retry.body.data.ticket?.ticketId as string | undefined;
    expect(successorId).toBeTruthy();
    expect(await prisma.playbackTicket.findUniqueOrThrow({ where: { id: successorId! } }))
      .toMatchObject({ status: 'ACTIVE', rotatedFromId: ticketId });
    // A rotation is the middle of one play, never a new one.
    expect(await prisma.videoPlay.count()).toBe(plays);
  });

  // The database itself refuses one of the two rotation writes. Whichever one
  // fails, neither may stay: no orphan successor, no released predecessor.
  it.each([
    ['the successor insert', 'BEFORE INSERT', 'NEW."rotatedFromId" IS NOT NULL'],
    ['the predecessor release', 'BEFORE UPDATE', `NEW.status = 'RELEASED' AND OLD.status = 'ACTIVE'`],
  ])('rolls back both rotation writes when %s fails in PostgreSQL', async (_label, timing, condition) => {
    const { prisma, ticketId, edge, heartbeat } = await fixture();
    const plays = await prisma.videoPlay.count();
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION rotation_fault() RETURNS trigger AS $$
      BEGIN IF ${condition} THEN RAISE EXCEPTION 'injected rotation fault'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER rotation_fault ${timing} ON playback_tickets FOR EACH ROW EXECUTE FUNCTION rotation_fault()`);
    try {
      await heartbeat(ticketId).expect(500);
      expect(await prisma.playbackTicket.findUniqueOrThrow({ where: { id: ticketId } }))
        .toMatchObject({ status: 'ACTIVE', releasedAt: null });
      expect(await prisma.playbackTicket.count({ where: { rotatedFromId: ticketId } })).toBe(0);
      expect(await edge(ticketId)).toEqual({ status: 200, live: true });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS rotation_fault ON playback_tickets');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS rotation_fault()');
    }
    const retry = await heartbeat(ticketId).expect(200);
    expect(retry.body.data.ticket?.ticketId).toBeTruthy();
    expect(await prisma.videoPlay.count()).toBe(plays);
  });
});
