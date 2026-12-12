import { randomInt } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';

import { QUEUE_NAMES } from '../../src/jobs/queue.constants';
import { StorageService } from '../../src/modules/storage/storage.service';

import { API, bootstrapTestApp, createCourse, createUser, enroll, http, login, shutdownTestApp } from './helpers';

describe('Redge playback grants against PostgreSQL and Redis', () => {
  afterEach(() => jest.restoreAllMocks());
  afterAll(shutdownTestApp);

  it('keeps one play across repeated renewals and denies expired, foreign, and revoked grants', async () => {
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
    const other = await createUser(prisma, { role: UserRole.STUDENT, phone: phone() });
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
        id: generationId, videoId, rootId: 'r1', sourceKey: video.sourceKey, status: 'PROCESSING', heights: [480],
        objectPrefix: `dash/${videoId}/${generationId}`,
      },
    });
    const { headers } = await login(app, student.phone, 'redge-fixture-web', 'web');
    const { headers: foreign } = await login(app, other.phone, 'redge-fixture-other', 'web');
    const issue = (auth: typeof headers) => http(app).post(`${API}/playback/videos/${videoId}/ticket`).set(auth)
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0')
      .send({ platform: 'web', delivery: 'auto', lessonId: lesson.id });
    await prisma.video.update({ where: { id: videoId }, data: { status: 'QUEUED' } });
    await issue(headers).expect(409);
    expect(await prisma.videoPlay.count({ where: { userId: student.id, videoId } })).toBe(0);
    await prisma.redgeDashAsset.update({
      where: { id: generationId },
      data: { status: 'READY', publishedAt: new Date(), sourceKey: 'redge-fixture/obsolete-source.mp4' },
    });
    await issue(headers).expect(409);
    await prisma.redgeDashAsset.update({ where: { id: generationId }, data: { sourceKey: video.sourceKey } });
    fixtureConfig.REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS = videoId;
    await issue(headers).expect(409);
    delete fixtureConfig.REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS;
    fixtureConfig.REDGE_WIDEVINE_ENABLED = 'false';
    await issue(headers).expect(409);
    fixtureConfig.REDGE_WIDEVINE_ENABLED = 'true';
    expect(await prisma.videoPlay.count({ where: { userId: student.id, videoId } })).toBe(0);
    await issue(foreign).expect(403);
    const first = await issue(headers).expect(200);
    expect(first.body.data.drm.licenseTransport).toBe('redge-proxy');
    const ticketId = first.body.data.ticketId as string;
    const initial = await prisma.playbackTicket.findUniqueOrThrow({ where: { id: ticketId } });
    expect(initial.playId).toBeTruthy();
    const plays = () => prisma.videoPlay.findMany({
      where: { userId: student.id, videoId }, select: { id: true, attemptNumber: true },
    });
    expect(await plays()).toEqual([{ id: initial.playId, attemptNumber: 1 }]);

    let currentId = ticketId;
    for (let rotation = 0; rotation < 2; rotation++) {
      const previousId = currentId;
      await prisma.playbackTicket.update({
        where: { id: previousId }, data: { expiresAt: new Date(Date.now() + 5_000) },
      });
      const heartbeat = await http(app).post(`${API}/playback/tickets/${previousId}/heartbeat`).set(headers)
        .send({ positionSeconds: rotation, watchedDeltaSeconds: rotation }).expect(200);
      currentId = heartbeat.body.data.ticket.ticketId as string;
      expect(currentId).not.toBe(previousId);
      const rotated = await prisma.playbackTicket.findUniqueOrThrow({ where: { id: currentId } });
      expect(rotated).toMatchObject({
        status: 'ACTIVE', playId: initial.playId, rotatedFromId: previousId, redgeAssetId: generationId,
        sessionId: initial.sessionId, deviceId: initial.deviceId,
      });
      expect(await plays()).toEqual([{ id: initial.playId, attemptNumber: 1 }]);
    }

    const fetcher = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Outbound requests disabled in grant tests'));
    try {
      const challenge = { videoId, kind: 'certificate', payload: 'CAQ=' };
      const license = (id: string, auth: typeof headers) =>
        http(app).post(`${API}/playback/tickets/${id}/widevine`).set(auth).send(challenge);
      await license(currentId, foreign).expect(403);
      await prisma.playbackTicket.update({
        where: { id: ticketId }, data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      await license(ticketId, headers).expect(403);
      await http(app).post(`${API}/auth/logout`).set(headers).expect(200);
      await license(currentId, headers).expect(401);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
    }
  });
  it('enforces admin course processing roles and atomically deduplicates PostgreSQL and BullMQ retry intents', async () => {
    const { app, prisma } = await bootstrapTestApp();
    const config = app.get(ConfigService);
    const originalGet = config.get.bind(config);
    jest.spyOn(config, 'get').mockImplementation((key: string, ...args: unknown[]) =>
      key === 'REDGE_AUTO_PROCESS' ? 'true' : Reflect.apply(originalGet, config, [key, ...args]),
    );
    const phone = () => '010' + randomInt(10_000_000, 99_999_999);
    const teacher = await createUser(prisma, { role: UserRole.TEACHER, phone: phone() });
    const admin = await createUser(prisma, { role: UserRole.ADMIN, phone: phone() });
    const master = await createUser(prisma, { role: UserRole.MASTER, phone: phone() });
    const course = await createCourse(prisma, { teacherId: teacher.id, sections: [{ title: 'Redge scheduling fixture', lessons: 2 }] });
    const [first, second] = course.sections[0].lessons;
    const ids = [first.video!.id, second.video!.id];
    for (const id of ids) {
      await prisma.video.update({ where: { id }, data: { sourceKey: 'redge-fixture/' + id + '.mp4' } });
    }
    jest.spyOn(app.get(StorageService), 'objectSizeStrict').mockImplementation(async (_, sourceKey) =>
      sourceKey.includes(ids[0]) ? 32_000 : null,
    );
    const { headers: teacherAuth } = await login(app, teacher.phone, 'redge-fixture-teacher', 'web');
    const { headers: adminAuth } = await login(app, admin.phone, 'redge-fixture-admin', 'web');
    const { headers: masterAuth } = await login(app, master.phone, 'redge-fixture-master', 'web');
    const request = (auth: typeof adminAuth, courseId: string, videoIds: string[], retryFailed?: boolean) =>
      http(app).post(API + '/videos/courses/' + courseId + '/redge/process').set(auth).send({ videoIds, retryFailed });
    await request(teacherAuth, course.id, ids).expect(403);
    await request(adminAuth, 'wrong-course', ids).expect(404);
    const queued = await request(adminAuth, course.id, ids).expect(201);
    expect(queued.body.data.results).toEqual([
      { videoId: ids[0], status: 'QUEUED' }, { videoId: ids[1], status: 'MISSING_SOURCE' },
    ]);
    await request(masterAuth, course.id, [ids[0]]).expect(201);
    const asset = await prisma.redgeDashAsset.findFirstOrThrow({ where: { videoId: ids[0] } });
    expect(asset.retryNumber).toBe(0);
    const queue = app.get<Queue>(getQueueToken(QUEUE_NAMES.redgeVideo));
    expect(await queue.getJob(asset.id)).toBeDefined();
    await prisma.redgeDashAsset.update({ where: { id: asset.id }, data: { status: 'FAILED' } });
    await Promise.all([
      request(adminAuth, course.id, [ids[0]], true).expect(201),
      request(masterAuth, course.id, [ids[0]], true).expect(201),
    ]);
    expect(await prisma.redgeDashAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ retryNumber: 1, status: 'QUEUED' });
    expect(await queue.getJob(asset.id + '-retry-1')).toBeDefined();
    expect(await queue.getJob(asset.id + '-retry-2')).toBeUndefined();
    expect(await prisma.redgeDashAsset.count({ where: { videoId: { in: ids } } })).toBe(1);
  });

});
