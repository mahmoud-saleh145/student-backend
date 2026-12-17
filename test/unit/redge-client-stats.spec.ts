import { ArgumentMetadata } from '@nestjs/common';

import { createAppValidationPipe } from '../../src/common/pipes/app-validation.pipe';
import { RedgeLicenseController } from '../../src/modules/playback/redge-license.controller';
import { RedgeUsageTelemetry } from '../../src/modules/playback/redge-usage-telemetry.service';

/**
 * Player-side Redge counters: what the web player reports per playback so
 * licences, reloads and failures can be divided by watched hours. Aggregate
 * day/month counters only, never who reported them.
 */
function telemetry() {
  const calls: [string, string, number][] = [];
  const expires: string[] = [];
  const pipeline = {
    hincrby: (key: string, field: string, value: number) => { calls.push([key, field, value]); return pipeline; },
    expire: (key: string) => { expires.push(key); return pipeline; },
    exec: async () => [],
  };
  const redis = { client: { pipeline: () => pipeline }, key: (...parts: string[]) => ['edu', ...parts].join(':') };
  return { service: new RedgeUsageTelemetry(redis as never), calls, expires };
}

const stats = {
  playingSeconds: 300, loads: 1, expiryReloads: 1, licenceRequests: 2,
  certificateRequests: 1, segmentRecoveries: 0,
};

describe('RedgeUsageTelemetry.recordClient', () => {
  it('adds the counts to the day and month totals, skipping zeros', () => {
    const t = telemetry();
    t.service.recordClient(stats, new Date('2026-12-18T10:00:00Z'));
    const day = t.calls.filter(([key]) => key === 'edu:redge-usage:day:2026-12-18');
    const month = t.calls.filter(([key]) => key === 'edu:redge-usage:month:2026-12');
    expect(day).toEqual(month.map(([, f, v]) => ['edu:redge-usage:day:2026-12-18', f, v]));
    expect(Object.fromEntries(day.map(([, f, v]) => [f, v]))).toEqual({
      'client:reports': 1, 'client:playing_seconds': 300, 'client:loads': 1, 'client:expiry_reloads': 1,
      'client:licence_requests': 2, 'client:certificate_requests': 1,
    });
    expect(t.expires).toEqual(['edu:redge-usage:day:2026-12-18', 'edu:redge-usage:month:2026-12']);
  });

  it('counts the fatal error by name and never by anything identifying', () => {
    const t = telemetry();
    t.service.recordClient({ ...stats, fatal: 'EXPIRED' });
    const fields = t.calls.map(([, field]) => field);
    expect(fields).toContain('client:fatal:EXPIRED');
    expect(fields.every((f) => /^client:[a-z_]+(?::[A-Z0-9_]+)?$/.test(f))).toBe(true);
  });

  it('never throws when Redis is unavailable', () => {
    const redis = { client: { pipeline: () => { throw new Error('down'); } }, key: (...p: string[]) => p.join(':') };
    expect(() => new RedgeUsageTelemetry(redis as never).recordClient(stats)).not.toThrow();
  });
});

describe('POST /playback/redge/client-stats validation', () => {
  const pipe = createAppValidationPipe();
  const type = Reflect.getMetadata('design:paramtypes', RedgeLicenseController.prototype, 'clientStats')[1];
  const meta: ArgumentMetadata = { type: 'body', metatype: type };

  it('accepts bounded counts', async () => {
    await expect(pipe.transform({ ...stats, fatal: 'LICENSE_REQUEST_FAILED' }, meta)).resolves.toMatchObject(stats);
  });

  it.each([
    ['an identifier', { ...stats, ticketId: 'tk_1' }],
    ['a negative count', { ...stats, loads: -1 }],
    ['an implausible count', { ...stats, licenceRequests: 101 }],
    ['more than 15 minutes of playing time', { ...stats, playingSeconds: 901 }],
    ['free text as the fatal code', { ...stats, fatal: 'see https://x' }],
    ['a missing count', { playingSeconds: 10 }],
  ])('refuses %s', async (_label, body) => {
    await expect(pipe.transform(body, meta)).rejects.toBeDefined();
  });

  it('records through the telemetry service', () => {
    const recordClient = jest.fn();
    const controller = Object.create(RedgeLicenseController.prototype) as RedgeLicenseController;
    (controller as unknown as { usage: unknown }).usage = { recordClient };
    expect(controller.clientStats({} as never, { ...stats } as never)).toEqual({ ok: true });
    expect(recordClient).toHaveBeenCalledWith(stats);
  });
});
