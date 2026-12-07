/**
 * Production playback monitor (operator laptop, one check per run).
 *
 *   node scripts/playback-monitor.js                  one check, alert on changes
 *   node scripts/playback-monitor.js --print          one check, print only (no alert, no state)
 *   node scripts/playback-monitor.js --backtest 7     replay the ticket rules over the last N days
 *   node scripts/playback-monitor.js --test-alert     send one clearly labelled test alert
 *
 * WHY: on 2026-12-05 and 2026-12-06 the media Worker answered 429 (Cloudflare's
 * daily request limit) for 72 and 71 minutes. Every mobile lecture failed while
 * the API, the database and every health check stayed green. This looks at what
 * students experience instead: do new playbacks actually play?
 *
 * READ ONLY. The database is read in a READ ONLY transaction, Cloudflare through
 * its analytics API, the Worker and API with one unauthenticated GET each. It
 * cannot block, throttle or cap anything: it only tells a person.
 *
 * It stores no student id, ticket id, signed URL or credential. Alerts carry counts.
 *
 * Environment:
 *   MONITOR_ENV_FILE       env file holding DATABASE_URL (or set DATABASE_URL)
 *   MONITOR_STATE_DIR      state + log directory (default: ./playback-monitor)
 *   MONITOR_WORKER_URL / MONITOR_API_HEALTH_URL
 *   MONITOR_CF_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN (Account Analytics: Read) or,
 *                          when unset, the machine's own `wrangler login`
 *   MONITOR_TELEGRAM_TOKEN / MONITOR_TELEGRAM_CHAT_ID   optional second channel
 */
/* global AbortSignal */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const WINDOW_MIN = 15;

/** Cloudflare list prices and included amounts, read 2026-12-07. */
const PRICING = {
  base: 5,
  includedRequests: 10e6,
  perMillionRequests: 0.3,
  includedCpuMs: 30e6,
  perMillionCpuMs: 0.02,
};

const LIMITS = {
  minStarts: 12, // below this a ratio is noise
  minUsers: 4, // one student with a bad connection is not an outage
  shortRatio: 0.8,
  minReloads: 15,
  reloadRatio: 0.6,
  minRenewals: 10,
  renewalMissRatio: 0.4,
  deniedPer15Min: 60,
  slowApiMs: 5000,
  minCfRequests: 200,
  cfServerErrorRatio: 0.02,
  cfForbiddenRatio: 0.1,
  projectedUsageRatio: 0.8,
  projectedCostUsd: 15,
};

const pct = (n, d) => (d > 0 ? Math.round((100 * n) / d) : 0);

/** Projects month-to-date usage to a full month and prices it. */
function projectMonth({ requests, cpuMs, elapsedDays, daysInMonth }) {
  const days = Math.max(elapsedDays, 0.5);
  const projRequests = (requests / days) * daysInMonth;
  const projCpuMs = (cpuMs / days) * daysInMonth;
  const overRequests = Math.max(0, projRequests - PRICING.includedRequests);
  const overCpu = Math.max(0, projCpuMs - PRICING.includedCpuMs);
  return {
    requests: Math.round(projRequests),
    cpuMs: Math.round(projCpuMs),
    costUsd:
      PRICING.base +
      (overRequests / 1e6) * PRICING.perMillionRequests +
      (overCpu / 1e6) * PRICING.perMillionCpuMs,
  };
}

/** Rules over the ticket counts of one 15-minute window. */
function evaluateTickets(t) {
  const out = [];
  if (t.starts >= LIMITS.minStarts && t.users >= LIMITS.minUsers) {
    if (t.short / t.starts >= LIMITS.shortRatio) {
      out.push({
        key: 'playback-not-starting',
        severity: 'critical',
        text: `${t.short} of ${t.starts} new mobile playbacks (${pct(t.short, t.starts)}%) watched under 5 seconds, ${t.users} students.`,
      });
    }
    if (t.reloads >= LIMITS.minReloads && t.reloads / t.starts >= LIMITS.reloadRatio) {
      out.push({
        key: 'quick-reloads',
        severity: 'warning',
        text: `${t.reloads} of ${t.starts} playbacks were reopened within 5 minutes by the same student, ${t.users} students.`,
      });
    }
  }
  const due = t.renewed + t.renewalMissed;
  if (due >= LIMITS.minRenewals && t.renewalMissed / due >= LIMITS.renewalMissRatio) {
    out.push({
      key: 'renewals-failing',
      severity: 'critical',
      text: `${t.renewalMissed} of ${due} playback tickets expired during playback without being renewed.`,
    });
  }
  if (t.denied >= LIMITS.deniedPer15Min) {
    out.push({
      key: 'tickets-denied',
      severity: 'warning',
      text: `${t.denied} playback tickets were refused in ${WINDOW_MIN} minutes.`,
    });
  }
  return out;
}

/** All rules. `null` for a source means it was not read; that is reported too. */
function evaluate(m) {
  const out = [];
  const w = m.worker;
  if (w.status === 429) {
    out.push({ key: 'worker-unavailable', severity: 'critical', text: 'The media Worker answers 429: Cloudflare is refusing requests. Lectures and PDFs cannot load.' });
  } else if (w.status !== 403) {
    // An unsigned request must be refused. Anything else is down, or open.
    out.push({
      key: 'worker-unavailable',
      severity: 'critical',
      text: w.status >= 200 && w.status < 300 ? 'The media Worker ANSWERED an unsigned request. Check media authorization now.' : `The media Worker answers ${w.status || 'nothing'} instead of 403 to an unsigned probe.`,
    });
  }
  if (m.api.status !== 200 || !m.api.database) {
    out.push({ key: 'api-unhealthy', severity: 'critical', text: `The API health check answers ${m.api.status || 'nothing'}${m.api.status === 200 ? ' with the database down' : ''}.` });
  } else if (m.api.ms > LIMITS.slowApiMs && m.worker.ms < LIMITS.slowApiMs / 2) {
    // Both slow means this laptop's own connection is slow.
    out.push({ key: 'api-slow', severity: 'warning', text: `The API health check took ${Math.round(m.api.ms)} ms.` });
  }
  if (m.tickets) out.push(...evaluateTickets(m.tickets));
  else out.push({ key: 'monitor-db-blind', severity: 'warning', text: 'The monitor cannot read playback tickets, so it cannot see failing playbacks.' });

  if (!m.cf) {
    out.push({ key: 'monitor-cf-blind', severity: 'warning', text: 'The monitor cannot read Cloudflare analytics (usage and cost are unknown).' });
    return out;
  }
  const { total, s429, s403, s5xx, failed } = m.cf.recent;
  if (s429 > 0) out.push({ key: 'worker-429', severity: 'critical', text: `${s429} Worker responses in the last hour were 429.` });
  if (total >= LIMITS.minCfRequests) {
    if ((s5xx + failed) / total >= LIMITS.cfServerErrorRatio) out.push({ key: 'worker-errors', severity: 'critical', text: `${s5xx} Worker 5xx responses and ${failed} failed runs in ${total} requests in the last hour.` });
    if (s403 / total >= LIMITS.cfForbiddenRatio) out.push({ key: 'worker-403', severity: 'warning', text: `${s403} of ${total} Worker responses (${pct(s403, total)}%) were 403 in the last hour.` });
  }
  const p = m.cf.month;
  if (p.requests >= PRICING.includedRequests * LIMITS.projectedUsageRatio || p.cpuMs >= PRICING.includedCpuMs * LIMITS.projectedUsageRatio) {
    out.push({ key: 'usage-high', severity: 'info', text: `Workers usage is heading for ${(p.requests / 1e6).toFixed(1)}M requests and ${(p.cpuMs / 1e6).toFixed(1)}M CPU-ms this month (10M and 30M are included). Service is not affected; extra use is billed.` });
  }
  if (p.costUsd >= LIMITS.projectedCostUsd) out.push({ key: 'cost-high', severity: 'info', text: `Workers cost is heading for about $${p.costUsd.toFixed(2)} this month.` });
  return out;
}

/**
 * Turns findings into messages: a probe finding must repeat on a second run
 * before it alerts (one lost packet is not an outage), one alert per condition,
 * a reminder after an hour (a day for info), one recovery message.
 */
function decide(state, findings, nowMs) {
  const next = {};
  const messages = [];
  const transient = new Set(['api-unhealthy', 'api-slow', 'worker-unavailable', 'monitor-db-blind', 'monitor-cf-blind']);
  for (const f of findings) {
    const prev = state[f.key];
    const s = prev ? { ...prev, count: prev.count + 1 } : { since: nowMs, count: 1, sentAt: null };
    const needed = transient.has(f.key) ? 2 : 1;
    const remindMs = f.severity === 'info' ? 24 * 3600e3 : 3600e3;
    if (s.count >= needed && (s.sentAt === null || nowMs - s.sentAt >= remindMs)) {
      messages.push({ severity: f.severity, text: (s.sentAt === null ? '' : 'Still open: ') + f.text });
      s.sentAt = nowMs;
    }
    next[f.key] = s;
  }
  for (const [key, s] of Object.entries(state)) {
    if (!next[key] && s.sentAt !== null) {
      messages.push({ severity: 'recovered', text: `Cleared: ${key}, after about ${Math.round((nowMs - s.since) / 60000)} minutes.` });
    }
  }
  return { state: next, messages };
}

// ---------------------------------------------------------------- collectors

const envFrom = (file) =>
  Object.fromEntries(
    fs.readFileSync(file, 'utf8').split(/\r?\n/)
      .map((l) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(l)).filter(Boolean)
      .map((m) => [m[1], m[2].trim().replace(/^["']|["']$/g, '')]),
  );

async function probe(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const body = await r.text();
    return { status: r.status, ms: Date.now() - t0, body };
  } catch {
    return { status: 0, ms: Date.now() - t0, body: '' };
  }
}

/**
 * One row per window ending at each generated instant. The window is shifted
 * back 2 minutes: a playback that has just started has not had a heartbeat yet
 * and would look like a 0-second one.
 */
const TICKET_SQL = `
WITH w AS (
  SELECT g AS e, g - interval '${WINDOW_MIN} minutes' AS s
  FROM generate_series($1::timestamp, $2::timestamp, interval '${WINDOW_MIN} minutes') g
)
SELECT w.e AS "end",
  (SELECT count(*) FROM playback_tickets t WHERE t.delivery='hls' AND t."rotatedFromId" IS NULL AND t."issuedAt" >= w.s AND t."issuedAt" < w.e)::int AS starts,
  (SELECT count(DISTINCT t."userId") FROM playback_tickets t WHERE t.delivery='hls' AND t."rotatedFromId" IS NULL AND t."issuedAt" >= w.s AND t."issuedAt" < w.e)::int AS users,
  (SELECT count(*) FROM playback_tickets t WHERE t.delivery='hls' AND t."rotatedFromId" IS NULL AND t."issuedAt" >= w.s AND t."issuedAt" < w.e AND t."watchedSeconds" < 5)::int AS short,
  (SELECT count(*) FROM playback_tickets t WHERE t.delivery='hls' AND t."rotatedFromId" IS NULL AND t."issuedAt" >= w.s AND t."issuedAt" < w.e
     AND EXISTS (SELECT 1 FROM playback_tickets x WHERE x."userId"=t."userId" AND x."videoId"=t."videoId" AND x."issuedAt" < t."issuedAt" AND x."issuedAt" >= t."issuedAt" - interval '5 minutes'))::int AS reloads,
  (SELECT count(*) FROM playback_tickets t WHERE t.delivery='hls' AND t."rotatedFromId" IS NOT NULL AND t."issuedAt" >= w.s AND t."issuedAt" < w.e)::int AS renewed,
  (SELECT count(*) FROM playback_tickets t WHERE t.delivery='hls' AND t."expiresAt" >= w.s AND t."expiresAt" < w.e
     AND t."releasedAt" IS NULL AND t."revokedAt" IS NULL AND t."lastHeartbeatAt" >= t."expiresAt" - interval '125 seconds'
     AND NOT EXISTS (SELECT 1 FROM playback_tickets x WHERE x."rotatedFromId"=t.id))::int AS "renewalMissed",
  (SELECT count(*) FROM security_events v WHERE v.type='TICKET_DENIED' AND v."occurredAt" >= w.s AND v."occurredAt" < w.e)::int AS denied
FROM w ORDER BY w.e`;

async function readTickets(databaseUrl, from, to) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '60s'");
        return tx.$queryRawUnsafe(TICKET_SQL, from, to);
      },
      { timeout: 90000, maxWait: 20000 },
    );
  } finally {
    await prisma.$disconnect();
  }
}

function cloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const file = path.join(process.env.APPDATA || '', 'xdg.config', '.wrangler', 'config', 'default.toml');
  const expires = Date.parse(/expiration_time\s*=\s*"([^"]+)"/.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '');
  if (!(expires - Date.now() > 120e3)) {
    // `wrangler whoami` renews an expired login.
    execFileSync('npx -y wrangler@3 whoami', { shell: true, stdio: 'ignore', timeout: 90000, windowsHide: true });
  }
  return /oauth_token\s*=\s*"([^"]+)"/.exec(fs.readFileSync(file, 'utf8'))[1];
}

async function readCloudflare(account, now) {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const range = (from) => `datetime_geq:"${from.toISOString()}",datetime_leq:"${now.toISOString()}"`;
  const query = `{viewer{accounts(filter:{accountTag:"${account}"}){
    recent:workersInvocationsAdaptive(limit:1000,filter:{${range(new Date(now.getTime() - 3600e3))}}){sum{requests} dimensions{httpResponseStatus status}}
    month:workersInvocationsAdaptive(limit:100,filter:{${range(monthStart)}}){sum{requests cpuTimeUs} dimensions{scriptName}}}}}`;
  const token = cloudflareToken();
  let data;
  let problem = '';
  // Cloudflare rate-limits analytics per user, shared with every other tool on this login.
  for (let attempt = 0; attempt < 3 && !data; attempt++) {
    if (attempt) await new Promise((done) => setTimeout(done, 20000));
    const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30000),
    });
    const body = await r.json().catch(() => null);
    data = body?.data?.viewer?.accounts?.[0];
    problem = `HTTP ${r.status} ${String(body?.errors?.[0]?.message ?? '').slice(0, 120)}`;
  }
  if (!data) throw new Error(`Cloudflare analytics: ${problem}`);
  const recent = { total: 0, s429: 0, s403: 0, s5xx: 0, failed: 0 };
  const harmless = ['success', 'clientDisconnected', 'responseStreamDisconnected'];
  for (const row of data.recent) {
    const n = row.sum.requests;
    const status = Number(row.dimensions.httpResponseStatus);
    recent.total += n;
    if (status === 429) recent.s429 += n;
    else if (status === 403) recent.s403 += n;
    else if (status >= 500) recent.s5xx += n;
    else if (!harmless.includes(row.dimensions.status)) recent.failed += n;
  }
  const sum = (k) => data.month.reduce((a, x) => a + x.sum[k], 0);
  return {
    recent,
    month: projectMonth({
      requests: sum('requests'),
      cpuMs: sum('cpuTimeUs') / 1000,
      elapsedDays: (now.getTime() - monthStart.getTime()) / 864e5,
      daysInMonth,
    }),
  };
}

// ------------------------------------------------------------------ delivery

function toast(title, text) {
  // Text reaches PowerShell through the environment, never through the command line.
  const ps = `[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];
$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(1);$t=$x.GetElementsByTagName('text');
[void]$t.Item(0).AppendChild($x.CreateTextNode($env:MON_TITLE));[void]$t.Item(1).AppendChild($x.CreateTextNode($env:MON_TEXT));
$id='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    env: { ...process.env, MON_TITLE: title, MON_TEXT: text }, stdio: 'ignore', timeout: 20000, windowsHide: true,
  });
}

/** True when at least one channel accepted the message. */
async function deliver(message) {
  const title = `Student Center: ${message.severity}`;
  let ok = false;
  if (process.platform === 'win32') {
    try { toast(title, message.text); ok = true; } catch { /* the log still has it */ }
  }
  const { MONITOR_TELEGRAM_TOKEN: token, MONITOR_TELEGRAM_CHAT_ID: chat } = process.env;
  if (token && chat) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: `${title}\n${message.text}` }), signal: AbortSignal.timeout(15000),
      });
      ok = ok || r.ok;
    } catch { /* never print the error: its URL holds the token */ }
  }
  return ok;
}

// ---------------------------------------------------------------------- main

async function main(argv) {
  const env = process.env.MONITOR_ENV_FILE ? envFrom(process.env.MONITOR_ENV_FILE) : {};
  const databaseUrl = process.env.DATABASE_URL || env.DATABASE_URL;
  const now = new Date();
  const end = new Date(now.getTime() - 120e3);

  if (argv[0] === '--test-alert') {
    console.log((await deliver({ severity: 'test', text: 'Test alert from the playback monitor. Nothing is wrong.' })) ? 'delivered' : 'NOT delivered');
    return;
  }
  if (argv[0] === '--backtest') {
    const rows = await readTickets(databaseUrl, new Date(end.getTime() - Number(argv[1] || 7) * 864e5), end);
    let fired = 0;
    for (const r of rows) {
      const f = evaluateTickets(r);
      if (f.length) { fired++; console.log(r.end.toISOString().slice(0, 16), f.map((x) => x.key).join(','), JSON.stringify({ ...r, end: undefined })); }
    }
    console.log(`${rows.length} windows, ${fired} would have alerted`);
    return;
  }

  // Probes first and alone: renewing the wrangler login blocks this process for
  // several seconds and would make healthy services look slow or down.
  const [worker, api] = await Promise.all([
    probe(process.env.MONITOR_WORKER_URL || 'https://edu-media-gate.startuppp3.workers.dev/hls/monitor-probe'),
    probe(process.env.MONITOR_API_HEALTH_URL || 'https://student-backend-814y.onrender.com/api/v1/meta/health'),
  ]);
  // Nothing answers and neither does a neutral host: this laptop is offline, so
  // the run says nothing about production. Open alerts are kept as they are.
  if (!worker.status && !api.status && !(await probe('https://1.1.1.1/cdn-cgi/trace')).status) {
    console.error(`${now.toISOString()} skipped: this machine is offline`);
    return;
  }
  const tickets = await readTickets(databaseUrl, end, end).then((r) => r[0]).catch(() => null);
  const cf = await readCloudflare(process.env.MONITOR_CF_ACCOUNT_ID, now).catch((e) => {
    console.error(e.message.slice(0, 200));
    return null;
  });
  const metrics = {
    worker: { status: worker.status, ms: worker.ms },
    api: { status: api.status, ms: api.ms, database: /"database":true/.test(api.body) },
    tickets,
    cf,
  };
  const findings = evaluate(metrics);
  if (argv[0] === '--print') {
    console.log(JSON.stringify({ metrics, findings }, null, 1));
    return;
  }

  const dir = process.env.MONITOR_STATE_DIR || path.resolve('playback-monitor');
  fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, 'state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const decision = decide(state, findings, now.getTime());
  const sent = [];
  for (const m of decision.messages) sent.push({ ...m, delivered: await deliver(m) });
  fs.writeFileSync(stateFile, JSON.stringify(decision.state));
  fs.appendFileSync(path.join(dir, `monitor-${now.toISOString().slice(0, 7)}.jsonl`), JSON.stringify({ at: now.toISOString(), metrics, open: findings.map((f) => f.key), sent }) + '\n');
}

module.exports = { evaluate, evaluateTickets, decide, projectMonth, PRICING };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`${e.name}: monitor run failed`);
    process.exitCode = 1;
  });
}
