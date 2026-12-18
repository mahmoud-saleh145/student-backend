import { ConfigService } from '@nestjs/config';

import type { AuthenticatedUser } from '../../src/common/types/request-context';
import { parseRedgeLicenseDuration, redgeLicenseSeconds } from '../../src/modules/playback/redge-license-policy';
import { RedgeLicenseService } from '../../src/modules/playback/redge-license.service';
import { grantedBucket, RedgeUsageTelemetry } from '../../src/modules/playback/redge-usage-telemetry.service';
import { RedgeWidevineService } from '../../src/modules/playback/redge-widevine.service';

const now = 1_800_000_000_000;

describe('Redge licence lifetime policy', () => {
  const config = (values: Record<string, string | undefined>) => ({ get: (name: string) => values[name] }) as unknown as ConfigService;
  const expiresIn = (seconds: number) => new Date(now + seconds * 1000);

  it('keeps the ticket-bound lifetime when the setting is unset, empty or invalid', () => {
    for (const value of [undefined, '', '  ', 'abc', '299', '7201', '3600.5', '-3600', '99999']) {
      expect(redgeLicenseSeconds(config({ REDGE_LICENSE_DURATION_SECONDS: value }), 'u', expiresIn(287), now)).toBe(287);
    }
    // The previous 600 s ceiling still applies to the ticket-bound lifetime.
    expect(redgeLicenseSeconds(config({}), 'u', expiresIn(5000), now)).toBe(600);
  });

  it('grants the configured lifetime, independent of the ticket, to everyone or only the allowlist', () => {
    expect(redgeLicenseSeconds(config({ REDGE_LICENSE_DURATION_SECONDS: '3600' }), 'u', expiresIn(287), now)).toBe(3600);
    const limited = config({ REDGE_LICENSE_DURATION_SECONDS: '3600', REDGE_LICENSE_DURATION_USER_IDS: ' qa-1 , qa-2 ' });
    expect(redgeLicenseSeconds(limited, 'qa-2', expiresIn(287), now)).toBe(3600);
    expect(redgeLicenseSeconds(limited, 'student', expiresIn(287), now)).toBe(287);
    expect(redgeLicenseSeconds(config({ REDGE_LICENSE_DURATION_SECONDS: '3600', REDGE_LICENSE_DURATION_USER_IDS: ' , ' }), 'x', expiresIn(287), now)).toBe(3600);
  });

  it('never grants anything for a ticket with no time left, whatever the setting', () => {
    expect(redgeLicenseSeconds(config({ REDGE_LICENSE_DURATION_SECONDS: '3600' }), 'u', expiresIn(0), now)).toBeLessThan(1);
    expect(redgeLicenseSeconds(config({ REDGE_LICENSE_DURATION_SECONDS: '3600' }), 'u', expiresIn(-30), now)).toBeLessThan(1);
  });

  it('parses only whole seconds from 300 to 7200', () => {
    expect(parseRedgeLicenseDuration('300')).toBe(300);
    expect(parseRedgeLicenseDuration(' 7200 ')).toBe(7200);
    expect(parseRedgeLicenseDuration('1e3')).toBeNull();
    expect(parseRedgeLicenseDuration('0')).toBeNull();
  });
});

describe('Redge licence service with a configured lifetime', () => {
  const student = { id: 'qa-student' } as AuthenticatedUser;
  const payload = Buffer.alloc(64, 7).toString('base64');
  const asset = { id: 'gen', videoId: 'video', rootId: 'r1', status: 'READY', publishedAt: new Date(now), heights: [480, 720] };

  function setup(settings: Record<string, string>, ticketSeconds = 287) {
    const ticket = { expiresAt: new Date(now + ticketSeconds * 1000), maxHeight: null, redgeAsset: asset };
    const authorize = jest.fn().mockResolvedValue(ticket);
    const license = jest.fn().mockResolvedValue(Buffer.from('license'));
    const all: Record<string, string> = {
      REDGE_WIDEVINE_ENABLED: 'true', REDGE_WIDEVINE_AUTH_CODE: 'test',
      REDGE_KEY_ROOT_R1: Buffer.alloc(32, 1).toString('base64url'), ...settings,
    };
    const service = new RedgeLicenseService(
      { get: (name: string) => all[name] } as never,
      { authorizeRedgeLicenseTicket: authorize } as never,
      { license, certificate: jest.fn() } as never,
      { key: (...parts: string[]) => parts.join(':'), client: { set: jest.fn().mockResolvedValue('OK') } } as never,
    );
    return { service, authorize, license };
  }

  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(now));
  afterEach(() => jest.restoreAllMocks());

  it('still authorises the live ticket first and then asks Redge for the configured lifetime', async () => {
    const { service, authorize, license } = setup({ REDGE_LICENSE_DURATION_SECONDS: '3600' });
    await service.issue(student, 'ticket', 'video', payload, 'license');
    expect(authorize).toHaveBeenCalledWith(student, 'ticket', 'video');
    expect(license.mock.calls[0][2]).toBe(3600);
  });

  it('uses the ticket-bound lifetime when the setting is unset (current production behaviour)', async () => {
    const { service, license } = setup({});
    await service.issue(student, 'ticket', 'video', payload, 'license');
    expect(license.mock.calls[0][2]).toBe(287);
  });

  it('does not reach Redge when the ticket is refused, even with a long lifetime configured', async () => {
    const { service, authorize, license } = setup({ REDGE_LICENSE_DURATION_SECONDS: '3600' });
    authorize.mockRejectedValueOnce(new Error('denied'));
    await expect(service.issue(student, 'ticket', 'video', payload, 'license')).rejects.toThrow('denied');
    expect(license).not.toHaveBeenCalled();
  });
});

describe('Redge usage telemetry', () => {
  function fakeRedis(fail = false) {
    const commands: unknown[][] = [];
    const pipeline = {
      hincrby: (...args: unknown[]) => { commands.push(['hincrby', ...args]); return pipeline; },
      expire: (...args: unknown[]) => { commands.push(['expire', ...args]); return pipeline; },
      exec: () => (fail ? Promise.reject(new Error('redis://secret-host:6379 down')) : Promise.resolve([])),
    };
    return { commands, redis: { key: (...parts: string[]) => ['edu', ...parts].join(':'), client: { pipeline: () => pipeline } } };
  }

  it('counts per day and month with coarse lifetime buckets and no identifiers', () => {
    const { commands, redis } = fakeRedis();
    const telemetry = new RedgeUsageTelemetry(redis as never);
    const logs: unknown[] = [];
    jest.spyOn((telemetry as unknown as { logger: { log: (e: unknown) => void } }).logger, 'log').mockImplementation((e) => { logs.push(e); });
    telemetry.record({ kind: 'license', outcome: 'ok', upstreamStatus: 200, grantedSeconds: 3600, elapsedMs: 120, now: new Date('2026-12-17T10:00:00Z') });
    expect(commands).toEqual([
      ['hincrby', 'edu:redge-usage:day:2026-12-17', 'license:ok', 1],
      ['hincrby', 'edu:redge-usage:day:2026-12-17', 'license:granted:le3600', 1],
      ['hincrby', 'edu:redge-usage:day:2026-12-17', 'license:granted_seconds', 3600],
      ['hincrby', 'edu:redge-usage:month:2026-12', 'license:ok', 1],
      ['hincrby', 'edu:redge-usage:month:2026-12', 'license:granted:le3600', 1],
      ['hincrby', 'edu:redge-usage:month:2026-12', 'license:granted_seconds', 3600],
      ['expire', 'edu:redge-usage:day:2026-12-17', 70 * 86400],
      ['expire', 'edu:redge-usage:month:2026-12', 400 * 86400],
    ]);
    expect(logs).toEqual([{ event: 'redge_drm_request', kind: 'license', outcome: 'ok', upstreamStatus: 200, grantedSeconds: 3600, elapsedMs: 120 }]);
  });

  it('counts failures and certificates without a lifetime, and survives a Redis failure without leaking its message', async () => {
    const { commands, redis } = fakeRedis(true);
    const telemetry = new RedgeUsageTelemetry(redis as never);
    const logger = (telemetry as unknown as { logger: { log: jest.Mock; warn: jest.Mock } }).logger;
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(() => telemetry.record({ kind: 'certificate', outcome: 'http_5xx', upstreamStatus: 503, grantedSeconds: 99, elapsedMs: 5 })).not.toThrow();
    expect(commands.filter(([name]) => name === 'hincrby').map(([, , field]) => field)).toEqual(['certificate:http_5xx', 'certificate:http_5xx']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-host');
  });

  it('buckets lifetimes coarsely', () => {
    expect([1, 300, 301, 600, 1800, 3600, 3601, 7200, 9000].map(grantedBucket))
      .toEqual(['le300', 'le300', 'le600', 'le600', 'le1800', 'le3600', 'le7200', 'le7200', 'gt7200']);
  });
});

describe('Redge transport usage recording', () => {
  const challenge = Buffer.alloc(64, 1);
  const keys = [{ id: Buffer.alloc(16, 2), value: Buffer.alloc(16, 3), track: 'AUDIO' as const }];
  const config = new ConfigService({ REDGE_WIDEVINE_ENABLED: 'true', REDGE_WIDEVINE_AUTH_CODE: 'fixture-code' });
  afterEach(() => jest.restoreAllMocks());

  it('records each request sent to Redge once, with outcome and granted lifetime, never keys or credentials', async () => {
    const record = jest.fn();
    const service = new RedgeWidevineService(config, { record } as never);
    jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation(() => undefined);
    const fetcher = jest.spyOn(globalThis, 'fetch');
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ payload: 'AQI=' })));
    await service.license(challenge, keys, 3600);
    fetcher.mockResolvedValueOnce(new Response('busy', { status: 503 }));
    await expect(service.license(challenge, keys, 3600)).rejects.toThrow();
    fetcher.mockResolvedValueOnce(new Response('no', { status: 403 }));
    await expect(service.certificate(Buffer.from([8, 4]))).rejects.toThrow();
    fetcher.mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    await expect(service.certificate(Buffer.from([8, 4]))).rejects.toThrow();
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ nope: true })));
    await expect(service.license(challenge, keys, 300)).rejects.toThrow();

    expect(record.mock.calls.map(([e]) => [e.kind, e.outcome, e.grantedSeconds])).toEqual([
      ['license', 'ok', 3600],
      ['license', 'http_5xx', undefined],
      ['certificate', 'http_4xx', undefined],
      ['certificate', 'transport', undefined],
      ['license', 'invalid_response', undefined],
    ]);
    const recorded = JSON.stringify(record.mock.calls);
    expect(recorded).not.toContain('fixture-code');
    expect(recorded).not.toContain(keys[0].value.toString('base64'));
    expect(recorded).not.toContain(challenge.toString('base64'));
  });

  it('does not count a request that never left (disabled or refused before fetch)', async () => {
    const record = jest.fn();
    const service = new RedgeWidevineService(new ConfigService({ REDGE_WIDEVINE_ENABLED: 'false' }), { record } as never);
    await expect(service.license(challenge, keys, 3600)).rejects.toThrow();
    await expect(service.license(challenge, keys, 0)).rejects.toThrow();
    expect(record).not.toHaveBeenCalled();
  });

  it('a throwing recorder never changes the licence result', async () => {
    const service = new RedgeWidevineService(config, { record: () => { throw new Error('boom'); } } as never);
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ payload: 'AQI=' })));
    await expect(service.license(challenge, keys, 3600)).resolves.toEqual(Buffer.from([1, 2]));
  });
});
