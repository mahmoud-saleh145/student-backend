import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedgeUsageTelemetry, type RedgeRequestOutcome } from './redge-usage-telemetry.service';

const endpoint = 'https://cloud-api.redge.media/api-services/v2/ls/wv';

export type RedgeTrackKey = {
  id: Buffer;
  value: Buffer;
  track: 'AUDIO' | 'VIDEO_SD' | 'VIDEO_HD';
};

/** Transport only. The playback service must authorize the ticket and resolve keys first. */
@Injectable()
export class RedgeWidevineService {
  private readonly logger = new Logger(RedgeWidevineService.name);
  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly usage?: RedgeUsageTelemetry,
  ) {}

  certificate(challenge: Buffer): Promise<Buffer> {
    return this.request('/certificate', challenge, {});
  }

  async license(challenge: Buffer, keys: readonly RedgeTrackKey[], duration: number): Promise<Buffer> {
    if (!keys.length || keys.length > 8 ||
        new Set(keys.map(({ id }) => id.toString('hex'))).size !== keys.length ||
        keys.some(({ id, value }) => id.length !== 16 || value.length !== 16) ||
        !Number.isSafeInteger(duration) || duration < 1 || duration > 7200) {
      throw new ServiceUnavailableException('Widevine asset or policy unavailable');
    }
    return this.request('', challenge, {
      content_key_specs: keys.map(({ id, value, track }) => ({
        key_id: id.toString('base64'),
        key: value.toString('base64'),
        track_type: track,
        security_level: 1,
      })),
      policy_overrides: {
        can_play: true,
        can_persist: false,
        can_renew: false,
        license_duration_seconds: duration,
        soft_enforce_playback_duration: false,
        soft_enforce_rental_duration: false,
      },
    }, duration);
  }

  private async request(path: '' | '/certificate', challenge: Buffer, options: object, grantedSeconds?: number): Promise<Buffer> {
    const enabled = this.config.get<string>('REDGE_WIDEVINE_ENABLED') === 'true';
    const code = this.config.get<string>('REDGE_WIDEVINE_AUTH_CODE')?.trim();
    if (!enabled || !code || !/^[\x21-\x7e]+$/.test(code)) {
      throw new ServiceUnavailableException('Widevine provider unavailable');
    }
    if (!challenge.length || challenge.length > 64 * 1024) {
      throw new ServiceUnavailableException('Invalid Widevine challenge');
    }
    await this.reserveLocalRequest();
    const started = performance.now();
    const signal = AbortSignal.timeout(8000);
    let phase = 'transport';
    let upstreamStatus: number | undefined;
    try {
      const response = await fetch(endpoint + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Auth-Code': code },
        body: JSON.stringify({ ...options, payload: challenge.toString('base64') }),
        redirect: 'error',
        signal,
      });
      upstreamStatus = response.status;
      phase = 'upstream_http';
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('Upstream response unavailable');
      }
      phase = 'response_body';
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 256 * 1024) throw new Error('Response exceeds limit');
        chunks.push(chunk);
      }
      phase = 'response_format';
      const { payload } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { payload?: unknown };
      if (typeof payload !== 'string' || !payload.length) throw new Error('Invalid payload');
      const data = Buffer.from(payload, 'base64');
      if (!data.length || data.toString('base64') !== payload) throw new Error('Invalid payload');
      this.recordUsage(path, 'ok', upstreamStatus, started, grantedSeconds);
      return data;
    } catch (error) {
      const code = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
      const transportCodes = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'ERR_TLS_CERT_ALTNAME_INVALID', 'SELF_SIGNED_CERT_IN_CHAIN'];
      this.logger.warn({
        event: 'redge_widevine_request_failed',
        operation: path === '/certificate' ? 'certificate' : 'license',
        phase: signal.aborted ? 'timeout' : phase,
        upstreamStatus,
        transportCode: typeof code === 'string' && transportCodes.includes(code) ? code : undefined,
        elapsedMs: Math.round(performance.now() - started),
      });
      const outcome: RedgeRequestOutcome = signal.aborted ? 'timeout'
        : phase === 'transport' ? 'transport'
          : phase === 'upstream_http' && upstreamStatus !== undefined && !(upstreamStatus >= 200 && upstreamStatus < 300)
            ? (upstreamStatus >= 500 ? 'http_5xx' : 'http_4xx')
            : 'invalid_response';
      this.recordUsage(path, outcome, upstreamStatus, started);
      throw new ServiceUnavailableException('Widevine provider request failed');
    }
  }

  /** Every request that was sent to Redge is counted once, whatever its outcome. Never throws. */
  private recordUsage(path: '' | '/certificate', outcome: RedgeRequestOutcome, upstreamStatus: number | undefined,
    started: number, grantedSeconds?: number): void {
    try {
      this.usage?.record({
        kind: path === '/certificate' ? 'certificate' : 'license',
        outcome,
        upstreamStatus,
        grantedSeconds,
        elapsedMs: Math.round(performance.now() - started),
      });
    } catch {
      // Telemetry must never change a licence outcome.
    }
  }

  private async reserveLocalRequest(): Promise<void> {
    const directory = this.config.get<string>('REDGE_LOCAL_REQUEST_BUDGET_DIR');
    if (directory === undefined || directory === '') return;
    if (!isAbsolute(directory)) throw new ServiceUnavailableException('Widevine test budget unavailable');

    // A slot is charged before fetch, including failed and interrupted requests.
    // Exclusive file creation makes concurrent processes share the same cap.
    const limit = Number(this.config.get<string>('REDGE_LOCAL_REQUEST_LIMIT') ?? '40');
    if (!Number.isSafeInteger(limit) || limit < 40 || limit > 10_000) {
      throw new ServiceUnavailableException('Widevine test budget unavailable');
    }
    for (let slot = 15; slot <= limit; slot++) {
      try {
        const lease = await open(join(directory, `request-${slot}.used`), 'wx', 0o600);
        try {
          await lease.sync();
        } finally {
          await lease.close();
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new ServiceUnavailableException('Widevine test budget unavailable');
        }
      }
    }
    throw new ServiceUnavailableException('Widevine test budget exhausted');
  }
}
