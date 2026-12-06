import { PlaybackService } from '../../src/modules/playback/playback.service';

describe('Redge license ticket authorization', () => {
  const now = 1_800_000_000_000;
  const user = { id: 'student', sessionId: 'session', deviceId: 'device', deviceKey: 'device-key', role: 'STUDENT', status: 'ACTIVE' };
  const ticket = {
    videoId: 'video', courseId: 'course', lessonId: 'lesson', status: 'ACTIVE', delivery: 'redge',
    expiresAt: new Date(now + 60_000), lastHeartbeatAt: new Date(now),
    session: { status: 'ACTIVE', expiresAt: new Date(now + 120_000) },
    device: { status: 'ACTIVE', deviceKey: 'device-key' },
    lesson: { courseId: 'course', deletedAt: null },
    video: { deletedAt: null, status: 'READY', lessonLinks: [{ lessonId: 'lesson' }] },
  };

  function setup(row: object | null = ticket) {
    const findFirst = jest.fn().mockResolvedValue(row);
    const authorizeLessonForPlayback = jest.fn().mockResolvedValue(undefined);
    const service = Object.assign(Object.create(PlaybackService.prototype), {
      prisma: { playbackTicket: { findFirst } },
      cfg: { heartbeatGrace: 60, heartbeatInterval: 30 },
      authorizeLessonForPlayback,
    });
    return { service, findFirst, authorizeLessonForPlayback };
  }

  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => jest.restoreAllMocks());

  it('binds the lookup to the authenticated student, session, device, video, and Redge delivery', async () => {
    const { service, findFirst, authorizeLessonForPlayback } = setup();
    await expect(service.authorizeRedgeLicenseTicket(user, 'ticket', 'video')).resolves.toEqual(ticket);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'ticket', userId: 'student', videoId: 'video', sessionId: 'session', deviceId: 'device', delivery: 'redge' },
    }));
    expect(authorizeLessonForPlayback).toHaveBeenCalledWith(user, 'video', ticket.lesson, { record: false });
  });

  it.each([
    null,
    { ...ticket, status: 'REVOKED' },
    { ...ticket, status: 'RELEASED' },
    { ...ticket, expiresAt: new Date(now) },
    { ...ticket, lastHeartbeatAt: new Date(now - 91_000) },
    { ...ticket, session: { ...ticket.session, status: 'REVOKED' } },
    { ...ticket, session: { ...ticket.session, expiresAt: new Date(now) } },
    { ...ticket, device: { status: 'REVOKED' } },
    { ...ticket, device: { status: 'ACTIVE', deviceKey: 'different-device-key' } },
    { ...ticket, lesson: { ...ticket.lesson, deletedAt: new Date(now) } },
    { ...ticket, video: { ...ticket.video, deletedAt: new Date(now) } },
    { ...ticket, video: { ...ticket.video, status: 'ARCHIVED' } },
    { ...ticket, video: { ...ticket.video, lessonLinks: [] } },
  ])('rejects an unavailable or stale grant before rechecking entitlement (%#)', async (row) => {
    const { service, authorizeLessonForPlayback } = setup(row);
    await expect(service.authorizeRedgeLicenseTicket(user, 'ticket', 'video')).rejects.toThrow();
    expect(authorizeLessonForPlayback).not.toHaveBeenCalled();
  });

  it('keeps a rotated grant usable only for media while its matching successor remains live', async () => {
    const successor = { status: 'ACTIVE', expiresAt: new Date(now + 30_000), playId: 'play', redgeAssetId: 'generation' };
    const rotated = { ...ticket, status: 'RELEASED', releasedAt: new Date(now - 5000),
      playId: 'play', redgeAssetId: 'generation', rotatedTo: successor };
    const { service } = setup(rotated);
    await expect(service.authorizeRedgeLicenseTicket(user, 'ticket', 'video', 'media')).resolves.toEqual(rotated);
    await expect(service.authorizeRedgeLicenseTicket(user, 'ticket', 'video')).rejects.toThrow();
    for (const row of [
      { ...rotated, status: 'REVOKED' },
      { ...rotated, expiresAt: new Date(now) },
      { ...rotated, releasedAt: new Date(now - 61_000) },
      { ...rotated, rotatedTo: { ...successor, status: 'REVOKED' } },
      { ...rotated, rotatedTo: { ...successor, expiresAt: new Date(now) } },
      { ...rotated, rotatedTo: { ...successor, playId: 'different-play' } },
      { ...rotated, rotatedTo: { ...successor, redgeAssetId: 'different-generation' } },
    ]) {
      await expect(setup(row).service.authorizeRedgeLicenseTicket(user, 'ticket', 'video', 'media')).rejects.toThrow();
    }
  });

  it('denies an unbound student before querying and propagates entitlement denial', async () => {
    const { service, findFirst, authorizeLessonForPlayback } = setup();
    await expect(service.authorizeRedgeLicenseTicket({ ...user, deviceId: null }, 'ticket', 'video')).rejects.toThrow();
    expect(findFirst).not.toHaveBeenCalled();
    authorizeLessonForPlayback.mockRejectedValueOnce(new Error('access revoked'));
    await expect(service.authorizeRedgeLicenseTicket(user, 'ticket', 'video')).rejects.toThrow('access revoked');
  });
});

describe('Redge playback generation selection', () => {
  const generation = {
    id: 'generation-1', objectPrefix: 'dash/video/generation-1', heights: [480, 720], rootId: 'r1',
  };

  function setup(enabled?: string, asset: object | null = generation) {
    const settings: Record<string, string | undefined> = {
      REDGE_WIDEVINE_ENABLED: enabled,
      REDGE_WIDEVINE_AUTH_CODE: 'test-only',
      REDGE_KEY_ROOT_R1: Buffer.alloc(32, 1).toString('base64url'),
    };
    const findFirst = jest.fn().mockResolvedValue(asset);
    const service = Object.assign(Object.create(PlaybackService.prototype), {
      config: { get: (key: string) => settings[key] },
      prisma: { redgeDashAsset: { findFirst } },
    });
    return { service, findFirst };
  }

  it('does not read assets when the feature flag is unset', async () => {
    const { service, findFirst } = setup();
    await expect(service.requireRedgeAsset('video', null)).rejects.toThrow();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('restricts renewal to the exact published generation', async () => {
    const { service, findFirst } = setup('true');
    await expect(service.requireRedgeAsset('video', 480, generation.id)).resolves.toBe(generation.id);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: generation.id, videoId: 'video', status: 'READY', publishedAt: { not: null } },
    }));
  });

  it('rejects a generation outside the quality grant or object prefix', async () => {
    const highOnly = setup('true', { ...generation, heights: [720] });
    await expect(highOnly.service.requireRedgeAsset('video', 480)).rejects.toThrow();
    const wrongPrefix = setup('true', { ...generation, objectPrefix: 'dash/other/generation-1' });
    await expect(wrongPrefix.service.requireRedgeAsset('video', null)).rejects.toThrow();
  });
});
