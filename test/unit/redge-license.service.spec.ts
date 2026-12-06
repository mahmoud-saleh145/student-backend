import type { AuthenticatedUser } from '../../src/common/types/request-context';
import { RedgeLicenseService } from '../../src/modules/playback/redge-license.service';

describe('Redge authenticated license dispatch', () => {
  const now = 1_800_000_000_000;
  const student = { id: 'student' } as AuthenticatedUser;
  const payload = Buffer.alloc(64, 7).toString('base64');
  const asset = { id: 'gen', videoId: 'video', rootId: 'r1', status: 'READY', publishedAt: new Date(now), heights: [480, 720] };
  const ticket = { expiresAt: new Date(now + 60_000), maxHeight: 480, redgeAsset: asset };

  function setup(enabled = 'true') {
    const authorize = jest.fn().mockResolvedValue(ticket);
    const license = jest.fn().mockResolvedValue(Buffer.from('license'));
    const certificate = jest.fn().mockResolvedValue(Buffer.from('certificate'));
    const set = jest.fn().mockResolvedValue('OK');
    const settings: Record<string, string> = {
        REDGE_WIDEVINE_ENABLED: enabled, REDGE_WIDEVINE_AUTH_CODE: 'test',
        REDGE_KEY_ROOT_R1: Buffer.alloc(32, 1).toString('base64url'),
    };
    const service = new RedgeLicenseService(
      { get: (name: string) => settings[name] } as never,
      { authorizeRedgeLicenseTicket: authorize } as never,
      { license, certificate } as never,
      { key: (...parts: string[]) => parts.join(':'), client: { set } } as never,
    );
    return { service, authorize, license, certificate, set };
  }

  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => jest.restoreAllMocks());

  it('does not query tickets or Redge with the feature disabled', async () => {
    const { service, authorize, license, certificate } = setup('false');
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow('provider unavailable');
    expect(authorize).not.toHaveBeenCalled();
    expect(license).not.toHaveBeenCalled();
    expect(certificate).not.toHaveBeenCalled();
  });

  it('never sends an upstream request if authorization fails', async () => {
    const { service, authorize, license, certificate, set } = setup();
    authorize.mockRejectedValueOnce(new Error('denied'));
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow('denied');
    expect(license).not.toHaveBeenCalled();
    expect(certificate).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('uses the pinned asset generation and omits keys above the authorized height', async () => {
    const { service, license, set } = setup();
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).resolves.toEqual(Buffer.from('license'));
    expect(set).toHaveBeenCalledTimes(1);
    expect(license).toHaveBeenCalledWith(Buffer.from(payload, 'base64'), [
      expect.objectContaining({ track: 'AUDIO' }),
      expect.objectContaining({ track: 'VIDEO_SD' }),
    ], 60);
  });

  it('denies a mismatched asset and a duplicate challenge', async () => {
    const { service, authorize, license, set } = setup();
    authorize.mockResolvedValueOnce({ ...ticket, redgeAsset: { ...asset, videoId: 'other' } });
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow();
    set.mockResolvedValueOnce(null);
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow();
    expect(license).not.toHaveBeenCalled();
  });

  it('fails closed if the replay reservation is unavailable', async () => {
    const { service, set, license } = setup();
    set.mockRejectedValueOnce(new Error('connection failed'));
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow('authorization unavailable');
    expect(license).not.toHaveBeenCalled();
  });

  it('keeps the certificate request away from key resolution and the upstream license endpoint', async () => {
    const { service, license, certificate, set } = setup();
    await expect(service.issue(student, 'ticket', 'video', 'CAQ=', 'certificate')).resolves.toEqual(Buffer.from('certificate'));
    expect(certificate).toHaveBeenCalledWith(Buffer.from([8, 4]));
    expect(license).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
});
