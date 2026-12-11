// Secrets added to .env after the first release, shared by init-env.mjs (new and existing .env) and upgrade-env.mjs.
// One list, so a new key is added in one place. Values are fresh random ones; callers only use them for keys that are absent.
import { randomBytes, randomInt } from 'node:crypto';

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
