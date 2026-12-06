import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RedisService } from '../../redis/redis.service';
import { deriveRedgeTrackKey } from './redge-keys';

const hexDigest = /^[a-f0-9]{64}$/;
const maximumWindowMs = 10 * 60_000;

export function redgeKeyCheckProof(root: string, nonce: string): string {
  if (!hexDigest.test(nonce)) throw new Error('Invalid Redge verification challenge');
  const key = deriveRedgeTrackKey(root, 'redge-check', 'non-production-r1', '480');
  key.value.fill(0);
  try {
    return createHmac('sha256', key.id).update('redge-runtime-key-check:v1:r1:' + nonce).digest('hex');
  } finally {
    key.id.fill(0);
  }
}

export function verifyRedgeKeyCheck(root: string, accessCode: string, nonce: string, proof: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(accessCode.trim()) || !hexDigest.test(proof)) return false;
  try {
    const expected = Buffer.from(redgeKeyCheckProof(root, nonce), 'hex');
    try {
      return timingSafeEqual(expected, Buffer.from(proof, 'hex'));
    } finally {
      expected.fill(0);
    }
  } catch {
    return false;
  }
}

export async function runRedgeStartupKeyCheck(
  redis: RedisService,
  setting: string,
  root: string,
  accessCode: string,
): Promise<boolean> {
  const match = /^([a-f0-9]{64}):(\d{13})$/.exec(setting);
  if (!match) return false;
  const [, nonce, deadline] = match;
  const remaining = Number(deadline) - Date.now();
  if (remaining <= 0 || remaining > maximumWindowMs) return false;

  // The proof is carried on authenticated Redis Pub/Sub, never written to a key.
  const channel = redis.key('redge-runtime-key-check', nonce);
  const subscriber = redis.client.duplicate({
    lazyConnect: true, connectTimeout: 5_000, maxRetriesPerRequest: 0,
    retryStrategy: () => null, autoResubscribe: false,
  });
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), remaining);
      function finish(result: boolean) {
        clearTimeout(timer);
        resolve(result);
      }
      subscriber.on('error', () => finish(false));
      subscriber.once('end', () => finish(false));
      subscriber.once('message', (received, proof) => finish(
        received === channel && Date.now() < Number(deadline) &&
          verifyRedgeKeyCheck(root, accessCode, nonce, proof),
      ));
      void subscriber.connect().then(() => subscriber.subscribe(channel)).catch(() => finish(false));
    });
  } catch {
    return false;
  } finally {
    subscriber.disconnect();
  }
}
