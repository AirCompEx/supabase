#!/usr/bin/env node
// Owner-run, idempotent: appends the keys a newer release needs to an existing .env (today: PG_META_CRYPTO_KEY for Studio, and
// the SUPAVISOR_* keys if an older install lacks them). It never changes, reorders or re-generates a value that is already there,
// and prints key NAMES only, never a value. --dry-run changes nothing.
//   node scripts/upgrade-env.mjs && docker compose up -d --build
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addedKeys } from './env-keys.mjs';

const envPath = join(dirname(fileURLToPath(import.meta.url)), '..', '.env');
const dryRun = process.argv.includes('--dry-run');

if (!existsSync(envPath)) {
  console.error('.env not found; run `node scripts/init-env.mjs` first.');
  process.exit(1);
}

// latin1 round-trips every byte, so the lines we do not touch stay byte-for-byte identical
const text = readFileSync(envPath, 'latin1');
const lines = text.split('\n');
const valueOf = (name) => {
  const line = lines.find((l) => l.startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(name.length + 1).replace(/\r$/, '').replace(/^(['"])(.*)\1$/, '$2');
};

const missing = addedKeys().filter(([k]) => valueOf(k) === undefined);
const empty = addedKeys().filter(([k]) => valueOf(k) === '').map(([k]) => k);
const short = valueOf('PG_META_CRYPTO_KEY');
if (short !== undefined && short !== '' && short.length < 32) {
  console.error('PG_META_CRYPTO_KEY in .env is shorter than 32 characters; not touching it. Replace it by hand with 32+ random characters.');
  process.exit(1);
}

if (missing.length > 0 && !dryRun) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lead = text === '' || text.endsWith('\n') ? '' : eol;
  writeFileSync(envPath, text + lead + missing.map(([k, v]) => `${k}=${v}`).join(eol) + eol, 'latin1');
}
console.log(`${dryRun ? 'dry run: would add' : 'added'} ${missing.length} key(s): ${missing.map(([k]) => k).join(', ') || 'none'}; every existing value left as it was.`);
if (empty.length > 0) console.log(`warning: ${empty.join(', ')} present but empty in .env; set a value by hand (not touched).`);
