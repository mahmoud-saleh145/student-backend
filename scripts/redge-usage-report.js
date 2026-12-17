#!/usr/bin/env node
/**
 * Read-only report of the Redge licence/certificate usage counters written by
 * src/modules/playback/redge-usage-telemetry.service.ts.
 *
 *   node scripts/redge-usage-report.js            last 14 days + months on record
 *   node scripts/redge-usage-report.js --days 31
 *
 * Needs REDIS_URL (and REDIS_PREFIX if not "edu") in the environment or .env.
 * Prints counts only: the counters hold no user, ticket or key data. Never
 * writes to Redis.
 */
'use strict';

try {
  require('dotenv').config();
} catch {
  // dotenv is optional for this script.
}
const Redis = require('ioredis');

const daysArg = process.argv.indexOf('--days');
const days = Math.min(70, Math.max(1, daysArg > 0 ? Number(process.argv[daysArg + 1]) || 14 : 14));
const prefix = process.env.REDIS_PREFIX || 'edu';
const url = process.env.REDIS_URL;
if (!url) {
  console.error('REDIS_URL is not set.');
  process.exit(1);
}

function summarise(hash) {
  const n = (field) => Number(hash[field] || 0);
  const sent = (kind) => Object.entries(hash)
    .filter(([field]) => field.startsWith(kind + ':') && !field.startsWith('license:granted'))
    .reduce((sum, [, value]) => sum + Number(value), 0);
  return {
    licenceSent: sent('license'),
    licenceOk: n('license:ok'),
    licenceFailed: sent('license') - n('license:ok'),
    certificateSent: sent('certificate'),
    certificateOk: n('certificate:ok'),
    grantedSecondsTotal: n('license:granted_seconds'),
    grantedBuckets: Object.fromEntries(Object.entries(hash)
      .filter(([field]) => field.startsWith('license:granted:'))
      .map(([field, value]) => [field.slice('license:granted:'.length), Number(value)])),
    // Reported by web players (client:* fields); per watched hour where known.
    player: (() => {
      const hours = n('client:playing_seconds') / 3600;
      const perHour = (value) => (hours > 0 ? Math.round((value / hours) * 100) / 100 : null);
      return {
        reports: n('client:reports'),
        watchedHours: Math.round(hours * 100) / 100,
        loads: n('client:loads'),
        expiryReloads: n('client:expiry_reloads'),
        licenceRequests: n('client:licence_requests'),
        certificateRequests: n('client:certificate_requests'),
        segmentRecoveries: n('client:segment_recoveries'),
        fatal: Object.fromEntries(Object.entries(hash)
          .filter(([field]) => field.startsWith('client:fatal:'))
          .map(([field, value]) => [field.slice('client:fatal:'.length), Number(value)])),
        perWatchedHour: {
          redgeLicencesSent: perHour(sent('license')),
          redgeCertificatesSent: perHour(sent('certificate')),
          expiryReloads: perHour(n('client:expiry_reloads')),
          playerLicenceRequests: perHour(n('client:licence_requests')),
        },
      };
    })(),
  };
}

(async () => {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
  await redis.connect();
  try {
    const rows = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      const hash = await redis.hgetall(`${prefix}:redge-usage:day:${date}`);
      if (Object.keys(hash).length) rows.push({ date, ...summarise(hash) });
    }
    const months = [];
    const now = new Date();
    for (let i = 12; i >= 0; i--) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7);
      const hash = await redis.hgetall(`${prefix}:redge-usage:month:${month}`);
      if (Object.keys(hash).length) months.push({ month, ...summarise(hash) });
    }
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), days: rows, months }, null, 2));
  } finally {
    await redis.quit().catch(() => undefined);
  }
})().catch((error) => {
  console.error('Report failed:', error.name);
  process.exit(1);
});
