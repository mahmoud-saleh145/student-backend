import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const tokenHash = createHash('sha256').update('test credential fixture').digest('hex');
const op = 'a'.repeat(32);
const nonce = 'b'.repeat(32);
const time = 1_800_000_000;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex');
const message = ['student-center:refresh:v1', tokenHash, op, nonce, time].join('\n');
const proof = [op, nonce, time, sign(null, Buffer.from(message), privateKey).toString('hex')].join('.');

describe('refresh recovery proof', () => {
  function verify() {
    return jest.requireActual('../../src/modules/auth/refresh-recovery').verifyRefreshRecoveryProof;
  }

  it('authenticates a fresh proof for the exact credential and operation', () => {
    expect(verify()(key, proof, tokenHash, time)).toEqual({ operation: op, nonce });
  });

  it.each([-30, -25, 25, 30])('accepts a device clock %i s away from the server', (skew) => {
    expect(verify()(key, proof, tokenHash, time + skew)).toEqual({ operation: op, nonce });
  });

  it.each([-86_400, -3600, -31, 31, 61, 300, 3600, 86_400])(
    'never accepts a proof %i s away, but recognises whose it is',
    (skew) => {
      expect(verify()(key, proof, tokenHash, time + skew)).toBe('stale');
    },
  );

  it('reports nothing about timing for a credential or key the proof was not signed for', () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!;
    const otherKey = Buffer.from(other, 'base64url').toString('hex');
    for (const at of [time, time + 3600]) {
      expect(verify()(key, proof, 'c'.repeat(64), at)).toBeNull();
      expect(verify()(otherKey, proof, tokenHash, at)).toBeNull();
      expect(verify()(key, proof.replace(String(time), String(time + 3600)), tokenHash, at)).toBeNull();
      expect(verify()(key, undefined, tokenHash, at)).toBeNull();
    }
  });
});
