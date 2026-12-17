import { Injectable, Logger } from '@nestjs/common';

import { RedisService } from '../../redis/redis.service';

export type RedgeRequestKind = 'license' | 'certificate';

/**
 * How one request that was SENT to Redge ended. Requests refused locally
 * (authorization, replay, disabled feature, local test budget) never reach
 * Redge and are not recorded: they cannot be billed.
 */
export type RedgeRequestOutcome = 'ok' | 'http_4xx' | 'http_5xx' | 'timeout' | 'transport' | 'invalid_response';

/** Day counters are kept ~2 months, month counters ~13 months. */
const DAY_TTL_SECONDS = 70 * 24 * 3600;
const MONTH_TTL_SECONDS = 400 * 24 * 3600;

/** Licence lifetimes are counted in coarse buckets, never per request. */
export function grantedBucket(seconds: number): string {
  for (const limit of [300, 600, 1800, 3600, 7200]) if (seconds <= limit) return `le${limit}`;
  return 'gt7200';
}

/**
 * Privacy-safe usage counters for the Redge licence service, so internal
 * usage can be reconciled with Redge's billing counter.
 *
 * Records ONLY: request kind, outcome class, upstream HTTP status class, the
 * granted licence lifetime (bucket and sum) and elapsed time. Never a user,
 * ticket, session, device, IP, challenge, licence, key or credential.
 *
 * Storage: two Redis hashes per UTC day/month (`redge-usage:day:YYYY-MM-DD`,
 * `redge-usage:month:YYYY-MM`), a handful of fields each. One pipelined round
 * trip per request (2-4 HINCRBY + 2 EXPIRE). Best effort: a Redis failure is
 * logged and never affects the licence response.
 */
@Injectable()
export class RedgeUsageTelemetry {
  private readonly logger = new Logger(RedgeUsageTelemetry.name);

  constructor(private readonly redis: RedisService) {}

  record(entry: {
    kind: RedgeRequestKind;
    outcome: RedgeRequestOutcome;
    upstreamStatus?: number;
    grantedSeconds?: number;
    elapsedMs: number;
    now?: Date;
  }): void {
    const { kind, outcome, upstreamStatus, grantedSeconds, elapsedMs } = entry;
    const granted = kind === 'license' && outcome === 'ok' && Number.isSafeInteger(grantedSeconds) ? grantedSeconds : undefined;
    this.logger.log({
      event: 'redge_drm_request',
      kind,
      outcome,
      upstreamStatus,
      grantedSeconds: granted,
      elapsedMs,
    });

    const iso = (entry.now ?? new Date()).toISOString();
    const day = this.redis.key('redge-usage', 'day', iso.slice(0, 10));
    const month = this.redis.key('redge-usage', 'month', iso.slice(0, 7));
    try {
      const pipeline = this.redis.client.pipeline();
      for (const key of [day, month]) {
        pipeline.hincrby(key, `${kind}:${outcome}`, 1);
        if (granted !== undefined) {
          pipeline.hincrby(key, `license:granted:${grantedBucket(granted)}`, 1);
          pipeline.hincrby(key, 'license:granted_seconds', granted);
        }
      }
      pipeline.expire(day, DAY_TTL_SECONDS);
      pipeline.expire(month, MONTH_TTL_SECONDS);
      void pipeline.exec().catch((error: Error) => {
        this.logger.warn({ event: 'redge_usage_counter_failed', reason: error.name });
      });
    } catch (error) {
      this.logger.warn({ event: 'redge_usage_counter_failed', reason: (error as Error).name });
    }
  }
}
