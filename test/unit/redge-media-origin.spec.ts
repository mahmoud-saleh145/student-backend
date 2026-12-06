import { MediaOriginController } from '../../src/modules/playback/media-origin.controller';

it('serves a signed DASH byte range through the local origin without reading the full file', async () => {
  const read = jest.fn(async () => ({ body: Buffer.from('abc'), contentRange: 'bytes 10-12/100' }));
  const fullRead = jest.fn(async () => Buffer.alloc(100));
  const origin = Object.assign(Object.create(MediaOriginController.prototype), {
    storage: { servesMediaLocally: true, verifyMediaSignature: () => true, getObjectRange: read, getObjectBuffer: fullRead },
    playback: { ticketLiveness: async () => ({ live: true }) },
  });
  const response = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };
  await origin.serve('dash/video/gen/video-480.mp4', '100', 'student', 'signature', 'session', 'device', 'ticket', '480',
    { method: 'GET', headers: { range: 'bytes=10-12' } }, response);
  expect(read).toHaveBeenCalledWith('media', 'dash/video/gen/video-480.mp4', 'bytes=10-12');
  expect(fullRead).not.toHaveBeenCalled();
  expect(response.setHeader).toHaveBeenCalledWith('Content-Range', 'bytes 10-12/100');
  expect(response.status).toHaveBeenCalledWith(206);
});
