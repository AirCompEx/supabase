import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecrets, encryptSecrets, newProjectSecrets, randomRef, safeEqual, signJwt } from '../src/crypto.js';

const keys = new Map([[1, Buffer.alloc(32, 7)]]);

describe('secrets sealing', () => {
  it('round-trips and carries the key id in the first byte', () => {
    const s = newProjectSecrets();
    const blob = encryptSecrets(keys, 1, s);
    expect(blob[0]).toBe(1);
    expect(decryptSecrets(keys, blob)).toEqual(s);
  });

  it('refuses a blob sealed with a key id it does not hold', () => {
    const blob = encryptSecrets(keys, 1, newProjectSecrets());
    blob[0] = 9;
    expect(() => decryptSecrets(keys, blob)).toThrow(/master key id 9/);
  });

  it('fails on tampering', () => {
    const blob = encryptSecrets(keys, 1, newProjectSecrets());
    blob[blob.length - 1] = (blob[blob.length - 1] ?? 0) ^ 1;
    expect(() => decryptSecrets(keys, blob)).toThrow();
  });
});

describe('project secrets', () => {
  it('signs anon and service_role keys with the project secret (HS256)', () => {
    const s = newProjectSecrets(1_000);
    for (const [token, role] of [[s.anon_key, 'anon'], [s.service_role_key, 'service_role']] as const) {
      const [h, b, sig] = token.split('.') as [string, string, string];
      expect(createHmac('sha256', s.jwt_secret).update(`${h}.${b}`).digest('base64url')).toBe(sig);
      const claims = JSON.parse(Buffer.from(b, 'base64url').toString()) as { role: string; iss: string; iat: number };
      expect(claims).toMatchObject({ role, iss: 'supabase', iat: 1_000 });
    }
  });

  it('gives every project role its own password', () => {
    const p = newProjectSecrets().passwords;
    expect(new Set(Object.values(p)).size).toBe(Object.values(p).length);
  });

  it('generates refs that are a single DNS label of ten letters', () => {
    for (let i = 0; i < 50; i++) expect(randomRef()).toMatch(/^[a-z]{10}$/);
  });

  it('signJwt output differs per secret', () => {
    expect(signJwt('a', { x: 1 })).not.toBe(signJwt('b', { x: 1 }));
  });

  it('safeEqual compares by value', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('', 'abc')).toBe(false);
  });
});
