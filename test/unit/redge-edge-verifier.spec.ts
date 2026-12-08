import { createHmac } from 'node:crypto';
import { createRedgeEdgeVerifier } from '../../src/modules/playback/redge-edge-verifier';

describe('Redge signed edge verifier', () => {
  const secret = 'test-only-edge-secret-more-than-32-bytes';
  const endpoint = '/api/v1/playback/redge/edge-state';
  const request = (ts = Date.now()) => endpoint + '?' + new URLSearchParams({
    ticket: 'ticket', uid: 'student', sid: 'session', did: 'device', video: 'video',
    generation: 'generation', nonce: 'test-nonce', ts: String(ts),
  });
  const proof = (path: string) => createHmac('sha256', secret).update(path).digest('base64url');
  function setup() {
    const findFirst = jest.fn().mockResolvedValue({
      playId: 'play', user: { role: 'STUDENT', status: 'ACTIVE' }, device: { deviceKey: 'bound' },
    });
    const authorizeRedgeLicenseTicket = jest.fn().mockResolvedValue({
      playId: 'play', redgeAsset: { id: 'generation', status: 'READY', publishedAt: new Date() },
    });
    const set = jest.fn().mockResolvedValue('OK');
    const verify = createRedgeEdgeVerifier(secret, endpoint, 2, { playbackTicket: { findFirst } } as never,
      { authorizeRedgeLicenseTicket } as never,
      { incrementWindow: jest.fn().mockResolvedValue(1), key: (...values: string[]) => values.join(':'), client: { set } } as never);
    return { verify, set, findFirst, authorizeRedgeLicenseTicket };
  }

  it('denies unsigned and stale traffic before contacting Redis or the database', async () => {
    const { verify, set, findFirst } = setup();
    const stale = request(Date.now() - 16_000);
    expect(await verify(request(), undefined)).toEqual({ status: 403, live: false });
    expect(await verify(stale, proof(stale))).toEqual({ status: 403, live: false });
    expect(set).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('binds the exact tuple and accepts each signed nonce once', async () => {
    const { verify, set, findFirst, authorizeRedgeLicenseTicket } = setup();
    const path = request();
    expect(await verify(path, proof(path))).toEqual({ status: 200, live: true });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: 'ticket', userId: 'student', sessionId: 'session', deviceId: 'device', videoId: 'video', redgeAssetId: 'generation',
    } }));
    expect(authorizeRedgeLicenseTicket).toHaveBeenCalledWith(expect.objectContaining({ id: 'student', deviceKey: 'bound' }), 'ticket', 'video', 'media');
    set.mockResolvedValueOnce(null);
    expect(await verify(path, proof(path))).toEqual({ status: 403, live: false });
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('requires preview authorization for an uncounted ticket (preview=%s)', async (isPreview) => {
    const { verify, findFirst, authorizeRedgeLicenseTicket } = setup();
    const path = request();
    findFirst.mockResolvedValueOnce({
      playId: null, user: { role: 'STUDENT', status: 'ACTIVE' }, device: { deviceKey: 'bound' },
    });
    authorizeRedgeLicenseTicket.mockResolvedValueOnce({
      playId: null, lesson: { isPreview },
      redgeAsset: { id: 'generation', status: 'READY', publishedAt: new Date() },
    });
    expect(await verify(path, proof(path))).toEqual({ status: 200, live: isPreview });
    expect(authorizeRedgeLicenseTicket).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'student', deviceKey: 'bound' }), 'ticket', 'video', 'media',
    );
  });

  it('fails closed when replay storage is down or the tuple is absent', async () => {
    const { verify, set, findFirst, authorizeRedgeLicenseTicket } = setup();
    const path = request();
    set.mockRejectedValueOnce(new Error('unavailable'));
    expect(await verify(path, proof(path))).toEqual({ status: 503, live: false });
    findFirst.mockResolvedValueOnce(null);
    expect(await verify(path, proof(path))).toEqual({ status: 200, live: false });
    expect(authorizeRedgeLicenseTicket).not.toHaveBeenCalled();
  });
});
