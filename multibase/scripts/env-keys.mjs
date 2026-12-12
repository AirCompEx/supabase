// Secrets added to .env after the first release, shared by init-env.mjs (new and existing .env) and upgrade-env.mjs.
// One list, so a new key is added in one place. Values are fresh random ones; callers only use them for keys that are absent.
import { randomBytes, randomInt } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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

// A crash between creating the temp file and renaming it leaves `.env.<pid>.<hex>.tmp` (a secret-bearing file) behind. Remove those
// older than `maxAgeMs` (default 1 hour; a younger one may belong to a writer running right now). Best effort: never throws, and only
// names that match the temp pattern exactly are touched, so `.env` and `.env.example` and the like are safe.
export const STALE_ENV_TEMP_MS = 60 * 60 * 1000;
export function removeStaleEnvTemps(dir, maxAgeMs = STALE_ENV_TEMP_MS, now = Date.now()) {
  try {
    for (const name of readdirSync(dir)) {
      if (!/^\.env\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) continue;
      try {
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) rmSync(p, { force: true });
      } catch {
        // a vanished or locked file is not worth failing the write for
      }
    }
  } catch {
    // an unreadable directory: the write itself reports the real problem
  }
}

// Replaces .env with `text` (a latin1 string, so every byte and line ending the caller kept is written back as it was) without ever
// leaving a truncated file: the new content goes to a temp file in the SAME directory (same filesystem, so the rename is one atomic
// step), is flushed to disk, takes over the original's permission bits, and only then is renamed over .env. A crash or a full disk
// before the rename leaves the old .env untouched; the temp file is removed on any failure.
// With { create: true } there must be no .env yet and none is replaced (a hard link that fails when the name exists, as the former
// `wx` open did), so a first run cannot leave a half-written .env that every later run would then refuse to replace.
export function writeEnvAtomic(envPath, text, { create = false } = {}) {
  removeStaleEnvTemps(dirname(envPath));
  const tmp = join(dirname(envPath), `.env.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const mode = !create && existsSync(envPath) ? statSync(envPath).mode & 0o777 : 0o600;
  let fd;
  try {
    fd = openSync(tmp, 'wx', mode);
    writeFileSync(fd, text, 'latin1');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, mode); // the open() mode is filtered by the umask
    if (create) linkSync(tmp, envPath);
    else renameSync(tmp, envPath);
  } catch (err) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  if (create) rmSync(tmp, { force: true });
}

// Appends KEY=value lines to an existing .env without touching a byte of it: when the file does not end with a newline one is
// inserted first (else the first new key would be glued onto the last line, corrupting it), in the file's own line-ending style.
export function appendEnvPairs(envPath, pairs) {
  if (pairs.length === 0) return;
  const text = readFileSync(envPath, 'latin1');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lead = text === '' || text.endsWith('\n') ? '' : eol;
  writeEnvAtomic(envPath, text + lead + pairs.map(([k, v]) => `${k}=${v}`).join(eol) + eol);
}
