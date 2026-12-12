// Secrets added to .env after the first release, shared by init-env.mjs (new and existing .env) and upgrade-env.mjs.
// One list, so a new key is added in one place. Values are fresh random ones; callers only use them for keys that are absent.
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export const hex = (n) => randomBytes(n).toString('hex');
export const alnum = (n) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from({ length: n }, () => chars[randomInt(chars.length)]).join('');
};

export const addedKeys = () => [
  // Supavisor (shared pooler); VAULT_ENC_KEY must be exactly 32 characters
  ['SUPAVISOR_SECRET_KEY_BASE', hex(32)],
  ['SUPAVISOR_VAULT_ENC_KEY', alnum(32)],
  ['SUPAVISOR_API_JWT_SECRET', hex(32)],
  ['SUPAVISOR_METRICS_JWT_SECRET', hex(32)],
  // Studio encrypts each database connection string with this key before sending it to the shared pg-meta (>= 32 characters)
  ['PG_META_CRYPTO_KEY', hex(32)],
];

// Appends KEY=value lines to an existing .env without touching a byte of it: when the file does not end with a newline one is
// inserted first (else the first new key would be glued onto the last line, corrupting it), in the file's own line-ending style.
export function appendEnvPairs(envPath, pairs) {
  if (pairs.length === 0) return;
  const text = readFileSync(envPath, 'latin1');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lead = text === '' || text.endsWith('\n') ? '' : eol;
  writeFileSync(envPath, text + lead + pairs.map(([k, v]) => `${k}=${v}`).join(eol) + eol, 'latin1');
}
