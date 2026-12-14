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

  it('refuses a proof outside its validity interval or for a different credential', () => {
    expect(verify()(key, proof, tokenHash, time + 61)).toBeNull();
    expect(verify()(key, proof, 'c'.repeat(64), time)).toBeNull();
  });
});
