import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// the router is a Deno module (top-level Deno.* calls), so it cannot be imported: run its marked pure block instead
const src = readFileSync(new URL('../../functions/main/index.ts', import.meta.url), 'utf8');
const block = /\/\/ claims:begin\n([\s\S]*?)\/\/ claims:end/.exec(src)?.[1];
if (!block) throw new Error('claims block not found in functions/main/index.ts');
const claimsValid = new Function(`${block}; return claimsValid;`)() as (claims: unknown, now: number) => boolean;

const now = 1_800_000_000;

describe('functions router: JWT time claims', () => {
  it('accepts a token with no time claims, a future exp, a past nbf', () => {
    expect(claimsValid({ role: 'anon' }, now)).toBe(true);
    expect(claimsValid({ exp: now + 1 }, now)).toBe(true);
    expect(claimsValid({ exp: now + 3600, nbf: now }, now)).toBe(true);
    expect(claimsValid({ nbf: now - 10 }, now)).toBe(true);
  });

  it('rejects an expired token, including the exact second', () => {
    expect(claimsValid({ exp: now }, now)).toBe(false);
    expect(claimsValid({ exp: now - 1 }, now)).toBe(false);
  });

  it('rejects a present but non-numeric exp (old code: treated as no expiry)', () => {
    for (const exp of ['0', '9999999999', '', null, true, {}, [], NaN, Infinity]) expect(claimsValid({ exp }, now)).toBe(false);
  });

  it('rejects a future nbf (old code: ignored) and a malformed nbf', () => {
    expect(claimsValid({ nbf: now + 86_400 }, now)).toBe(false);
    for (const nbf of ['0', null, NaN, -Infinity, {}]) expect(claimsValid({ nbf }, now)).toBe(false);
  });

  it('rejects claims that are not an object', () => {
    for (const c of [null, 'x', 5, [], undefined]) expect(claimsValid(c, now)).toBe(false);
  });
});
