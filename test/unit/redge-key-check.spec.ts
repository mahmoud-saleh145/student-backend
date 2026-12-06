import { redgeKeyCheckProof, verifyRedgeKeyCheck } from '../../src/modules/playback/redge-key-check';

describe('Redge startup key verification', () => {
  const root = Buffer.alloc(32, 41).toString('base64url');
  const other = Buffer.alloc(32, 42).toString('base64url');
  const nonce = 'd'.repeat(64);

  it('accepts only the matching production root and authorized challenge', () => {
    const proof = redgeKeyCheckProof(root, nonce);
    expect(verifyRedgeKeyCheck(root, 'fixture-access-code', nonce, proof)).toBe(true);
    expect(verifyRedgeKeyCheck(other, 'fixture-access-code', nonce, proof)).toBe(false);
    expect(verifyRedgeKeyCheck(root, 'fixture-access-code', 'e'.repeat(64), proof)).toBe(false);
    expect(verifyRedgeKeyCheck(root, '', nonce, proof)).toBe(false);
    expect(verifyRedgeKeyCheck(root, 'invalid access code', nonce, proof)).toBe(false);
    expect(verifyRedgeKeyCheck('invalid', 'fixture-access-code', nonce, proof)).toBe(false);
    expect(verifyRedgeKeyCheck(root, 'fixture-access-code', nonce, 'garbage')).toBe(false);
  });
});
