import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedgeWidevineService } from '../../src/modules/playback/redge-widevine.service';

describe('Redge Widevine transport', () => {
  const challenge = Buffer.alloc(64, 1);
  const keys = [
    { id: Buffer.alloc(16, 2), value: Buffer.alloc(16, 3), track: 'AUDIO' as const },
    { id: Buffer.alloc(16, 4), value: Buffer.alloc(16, 5), track: 'VIDEO_SD' as const },
  ];
  const config = (enabled = 'true', code = 'fixture-code') => new ConfigService({
    REDGE_WIDEVINE_ENABLED: enabled,
    REDGE_WIDEVINE_AUTH_CODE: code,
  });
  const valid = () => new Response(JSON.stringify({ payload: 'AQI=' }));
  afterEach(() => jest.restoreAllMocks());

  it('fails closed before network I/O when disabled or missing credentials', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    await expect(new RedgeWidevineService(config('false')).license(challenge, keys, 60)).rejects.toThrow('unavailable');
    await expect(new RedgeWidevineService(config('true', '')).certificate(challenge)).rejects.toThrow('unavailable');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends one fixed-host request with server-owned track keys and bounded playback policy', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(valid());
    const service = new RedgeWidevineService(config());
    await expect(service.license(challenge, keys, 60)).resolves.toEqual(Buffer.from([1, 2]));
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, input] = fetcher.mock.calls[0];
    expect(url).toBe('https://cloud-api.redge.media/api-services/v2/ls/wv');
    expect(input?.redirect).toBe('error');
    expect(input?.headers).toMatchObject({ 'Auth-Code': 'fixture-code' });
    const body = JSON.parse(input?.body as string);
    expect(body.content_key_specs.map(({ track_type, security_level }: { track_type: string; security_level: number }) => [track_type, security_level]))
      .toEqual([['AUDIO', 1], ['VIDEO_SD', 1]]);
    expect(body.policy_overrides).toMatchObject({ can_persist: false, can_renew: false, license_duration_seconds: 60 });
  });

  it('keeps asset keys out of certificate requests', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(valid());
    await new RedgeWidevineService(config()).certificate(Buffer.from([8, 4]));
    const [url, input] = fetcher.mock.calls[0];
    expect(url).toMatch(/\/certificate$/);
    expect(JSON.parse(input?.body as string)).toEqual({ payload: 'CAQ=' });
  });

  it('rejects duplicate keys and unlimited lifetimes before a request', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    const service = new RedgeWidevineService(config());
    await expect(service.license(challenge, [keys[0], keys[0]], 60)).rejects.toThrow('unavailable');
    await expect(service.license(challenge, keys, 0)).rejects.toThrow('unavailable');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sanitizes upstream errors and does not retry', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('sensitive upstream detail', { status: 503 }));
    await expect(new RedgeWidevineService(config()).license(challenge, keys, 60))
      .rejects.toThrow('Widevine provider request failed');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new Response('sensitive upstream body', { status: 429 }), 'upstream_http', 429, undefined],
    [new Response('{"payload":"sensitive invalid payload"}'), 'response_format', 200, undefined],
    [new TypeError('sensitive transport failure', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), 'transport', undefined, 'UND_ERR_CONNECT_TIMEOUT'],
  ] as const)('logs fixed diagnostic fields without challenge or response data (%#)', async (outcome, phase, status, code) => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    await expect(new RedgeWidevineService(config()).certificate(Buffer.from([8, 4])))
      .rejects.toThrow('Widevine provider request failed');
    expect(warn.mock.calls[0]).toEqual([{
      event: 'redge_widevine_request_failed', operation: 'certificate', phase,
      upstreamStatus: status, transportCode: code, elapsedMs: expect.any(Number),
    }]);
  });

  it('rejects an invalid Base64 response', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"payload":"not base64!"}'));
    await expect(new RedgeWidevineService(config()).certificate(challenge)).rejects.toThrow('provider request failed');
  });
});

it('counts certificate and licence attempts across service instances and refuses beyond 26', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redge-budget-'));
  const fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"payload":"AQI="}'));
  const configuration = new ConfigService({
    REDGE_WIDEVINE_ENABLED: 'true', REDGE_WIDEVINE_AUTH_CODE: 'fixture',
    REDGE_LOCAL_REQUEST_BUDGET_DIR: directory,
  });
  try {
    const requests = await Promise.allSettled(Array.from({ length: 30 }, (_, index) => {
      const service = new RedgeWidevineService(configuration);
      return index % 2 === 0 ? service.certificate(Buffer.from([8, 4])) :
        service.license(Buffer.alloc(64), [{ id: Buffer.alloc(16), value: Buffer.alloc(16), track: 'AUDIO' }], 60);
    }));
    expect(requests.filter((request) => request.status === 'fulfilled')).toHaveLength(26);
    expect(fetcher).toHaveBeenCalledTimes(26);
    await expect(new RedgeWidevineService(configuration).certificate(Buffer.from([8, 4]))).rejects.toThrow('budget');
    expect(fetcher).toHaveBeenCalledTimes(26);
  } finally {
    fetcher.mockRestore();
    await rm(directory, { force: true, recursive: true });
  }
});
