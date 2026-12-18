import { createPublicKey, verify } from 'node:crypto';

export const REFRESH_RECOVERY_SECONDS = 300;
const PROOF_MAX_AGE_SECONDS = 30;
const HEX_PUBLIC_KEY = /^[a-f0-9]{64}$/;
const PROOF = /^([a-f0-9]{32})\.([a-f0-9]{32})\.(\d{10})\.([a-f0-9]{128})$/;

export function readRefreshRecoveryKey(value?: string): string | null {
  return value && HEX_PUBLIC_KEY.test(value) ? value : null;
}

/**
 * `null` is a proof that proves nothing. `'stale'` is one the enrolled key did
 * sign for this very token, but outside the accepted time window: a phone with
 * a wrong clock, or an old proof being replayed. It authorizes nothing either;
 * it only tells the caller the holder may be asked to sign again.
 */
export function verifyRefreshRecoveryProof(
  publicKey: string,
  rawProof: string | undefined,
  tokenHash: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { operation: string; nonce: string } | 'stale' | null {
  const fields = rawProof && PROOF.exec(rawProof);
  if (!fields || !readRefreshRecoveryKey(publicKey)) return null;
  const [, operation = '', nonce = '', signedAt = '', signature = ''] = fields;

  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'hex').toString('base64url') },
      format: 'jwk',
    });
    const message = ['student-center:refresh:v1', tokenHash, operation, nonce, signedAt].join('\n');
    if (!verify(null, Buffer.from(message), key, Buffer.from(signature, 'hex'))) return null;
    return Math.abs(nowSeconds - Number(signedAt)) > PROOF_MAX_AGE_SECONDS
      ? 'stale'
      : { operation, nonce };
  } catch {
    return null;
  }
}
