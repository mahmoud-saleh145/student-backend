import { createPublicKey, verify } from 'node:crypto';

export const REFRESH_RECOVERY_SECONDS = 300;
const PROOF_MAX_AGE_SECONDS = 30;
const HEX_PUBLIC_KEY = /^[a-f0-9]{64}$/;
const PROOF = /^([a-f0-9]{32})\.([a-f0-9]{32})\.(\d{10})\.([a-f0-9]{128})$/;

export function readRefreshRecoveryKey(value?: string): string | null {
  return value && HEX_PUBLIC_KEY.test(value) ? value : null;
}

export function verifyRefreshRecoveryProof(
  publicKey: string,
  rawProof: string | undefined,
  tokenHash: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { operation: string; nonce: string } | null {
  const fields = rawProof && PROOF.exec(rawProof);
  if (!fields || !readRefreshRecoveryKey(publicKey)) return null;
  const [, operation = '', nonce = '', signedAt = '', signature = ''] = fields;
  const age = nowSeconds - Number(signedAt);
  if (age < -PROOF_MAX_AGE_SECONDS || age > PROOF_MAX_AGE_SECONDS) return null;

  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'hex').toString('base64url') },
      format: 'jwk',
    });
    const message = ['student-center:refresh:v1', tokenHash, operation, nonce, signedAt].join('\n');
    return verify(null, Buffer.from(message), key, Buffer.from(signature, 'hex'))
      ? { operation, nonce }
      : null;
  } catch {
    return null;
  }
}
