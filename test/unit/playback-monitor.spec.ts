/**
 * Playback monitor rules, with the two Cloudflare-limit outages of December 2026
 * as the reference case: the API stayed healthy while no lecture played.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { evaluate, decide, projectMonth } = require('../../scripts/playback-monitor.js');

const quiet = { starts: 20, users: 15, short: 3, reloads: 2, renewed: 60, renewalMissed: 3, denied: 1 };
const healthy = {
  worker: { status: 403, ms: 200 },
  api: { status: 200, ms: 500, database: true },
  tickets: quiet,
  cf: {
    recent: { total: 7000, s429: 0, s403: 20, s5xx: 0, failed: 0 },
    month: { requests: 5e6, cpuMs: 6.5e6, costUsd: 5 },
  },
};
const alertKeys = (m: object): string[] => evaluate(m).map((f: { key: string }) => f.key);

describe('playback monitor', () => {
  it('is silent on a healthy evening', () => {
    expect(alertKeys(healthy)).toEqual([]);
  });

  it('reports the December outage even though the API is healthy', () => {
    const outage = { ...healthy, worker: { status: 429, ms: 100 }, tickets: { ...quiet, starts: 60, short: 60, reloads: 45 } };
    expect(alertKeys(outage)).toEqual(['worker-unavailable', 'playback-not-starting', 'quick-reloads']);
  });

  it('does not alert on one student with a bad connection', () => {
    expect(alertKeys({ ...healthy, tickets: { ...quiet, starts: 30, users: 1, short: 30, reloads: 29 } })).toEqual([]);
  });

  it('blames the API for slowness only when the laptop connection is fine', () => {
    const api = { status: 200, ms: 9000, database: true };
    expect(alertKeys({ ...healthy, api })).toEqual(['api-slow']);
    expect(alertKeys({ ...healthy, api, worker: { status: 403, ms: 8000 } })).toEqual([]);
  });

  it('treats an unsigned request being served as critical', () => {
    const [f] = evaluate({ ...healthy, worker: { status: 200, ms: 50 } });
    expect(f.severity).toBe('critical');
    expect(f.text).toContain('unsigned');
  });

  it('reports failing renewals, Worker errors and 429s', () => {
    expect(alertKeys({ ...healthy, tickets: { ...quiet, renewed: 5, renewalMissed: 10 } })).toEqual(['renewals-failing']);
    expect(alertKeys({ ...healthy, cf: { ...healthy.cf, recent: { total: 1000, s429: 5, s403: 0, s5xx: 30, failed: 0 } } })).toEqual(['worker-429', 'worker-errors']);
  });

  it('says so when it cannot see, instead of looking healthy', () => {
    expect(alertKeys({ ...healthy, tickets: null, cf: null })).toEqual(['monitor-db-blind', 'monitor-cf-blind']);
  });

  it('prices usage above the included amounts and warns before they are reached', () => {
    const p = projectMonth({ requests: 5e6, cpuMs: 5e6, elapsedDays: 10, daysInMonth: 30 });
    expect(p.requests).toBe(15e6);
    expect(p.costUsd).toBeCloseTo(5 + 5 * 0.3);
    expect(alertKeys({ ...healthy, cf: { ...healthy.cf, month: p } })).toEqual(['usage-high']);
  });

  it('alerts once, reminds hourly and reports recovery', () => {
    const f = [{ key: 'playback-not-starting', severity: 'critical', text: 'x' }];
    const a = decide({}, f, 0);
    expect(a.messages).toHaveLength(1);
    const b = decide(a.state, f, 10 * 60e3);
    expect(b.messages).toHaveLength(0);
    const c = decide(b.state, f, 60 * 60e3);
    expect(c.messages[0].text).toContain('Still open');
    const d = decide(c.state, [], 70 * 60e3);
    expect(d.messages[0].severity).toBe('recovered');
    expect(d.state).toEqual({});
  });

  it('needs a probe failure twice before alerting, and sends no recovery for one it never sent', () => {
    const f = [{ key: 'api-unhealthy', severity: 'critical', text: 'x' }];
    const a = decide({}, f, 0);
    expect(a.messages).toHaveLength(0);
    expect(decide(a.state, [], 1).messages).toHaveLength(0);
    expect(decide(a.state, f, 1).messages).toHaveLength(1);
  });
});

export {};
