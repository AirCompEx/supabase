#!/usr/bin/env node
// Resets the dashboard password: rewrites only the DASHBOARD_PASSWORD_HASH line of .env, then recreates Caddy.
// Random 20-char password by default; DASHBOARD_PASSWORD=<value> sets your own. --dry-run touches neither .env nor Caddy.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const dryRun = process.argv.includes('--dry-run');
// keep in sync with the caddy image in compose.yaml and scripts/init-env.mjs
const CADDY_IMAGE = 'caddy:2.11.9';

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!existsSync(envPath)) fail('.env not found; run `node scripts/init-env.mjs` first.');

const chosen = process.env.DASHBOARD_PASSWORD;
if (chosen !== undefined && (chosen === '' || /[\r\n]/.test(chosen))) {
  fail('DASHBOARD_PASSWORD must be non-empty and on a single line.');
}
const password = chosen ?? randomBytes(15).toString('base64url'); // 15 bytes -> exactly 20 chars

// latin1 round-trips every byte, so the lines we do not touch stay byte-for-byte identical
const text = readFileSync(envPath, 'latin1');
const lines = text.split('\n'); // a trailing \r (CRLF files) stays attached to its line
const hashIdx = lines.findIndex((l) => l.startsWith('DASHBOARD_PASSWORD_HASH='));
if (hashIdx === -1) fail('.env has no DASHBOARD_PASSWORD_HASH= line; not touching it.');
const userLine = lines.find((l) => l.startsWith('DASHBOARD_USERNAME='));
if (!userLine) fail('.env has no DASHBOARD_USERNAME= line; not touching it.');
const username = userLine.slice('DASHBOARD_USERNAME='.length).replace(/\r$/, '').replace(/^(['"])(.*)\1$/, '$2');

const hashed = spawnSync('docker', ['run', '--rm', CADDY_IMAGE, 'caddy', 'hash-password', '--plaintext', password], {
  encoding: 'utf8',
});
const hash = (hashed.stdout ?? '').trim();
if (hashed.status !== 0 || !hash.startsWith('$2')) {
  fail(`could not compute the hash with \`docker run ${CADDY_IMAGE} caddy hash-password\``);
}

// single quotes, as init-env.mjs writes it: docker compose does not interpolate $ inside them
const eol = lines[hashIdx].endsWith('\r') ? '\r' : '';
lines[hashIdx] = `DASHBOARD_PASSWORD_HASH='${hash}'${eol}`;

if (dryRun) {
  console.log('OK (dry run)');
  process.exit(0);
}

writeFileSync(envPath, lines.join('\n'), 'latin1');

// Caddy reads the env only at start; the hash change makes compose recreate it, --force-recreate makes it certain
const up = spawnSync('docker', ['compose', 'up', '-d', '--force-recreate', '--no-deps', 'caddy'], {
  cwd: root,
  stdio: ['ignore', 'ignore', 'inherit'],
});
if (up.status !== 0) {
  fail('.env updated, but `docker compose up -d --force-recreate --no-deps caddy` failed; run it yourself. The new password is NOT shown.');
}

console.log(`dashboard username: ${username}`);
console.log(`dashboard password: ${password}`);
console.log('(shown once; it is not stored anywhere, only its hash is in .env)');
