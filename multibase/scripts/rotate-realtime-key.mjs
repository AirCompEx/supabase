#!/usr/bin/env node
// Owner-run ONE-TIME MIGRATION for an install made before REALTIME_DB_ENC_KEY existed (Realtime then used the public stock key).
// Despite its name it does NOT rotate by default. Usage: node scripts/rotate-realtime-key.mjs [--dry-run] [--rotate]
//   1. appends a random REALTIME_DB_ENC_KEY to .env, only if .env has none (an existing key is kept, unless --rotate)
//   2. rebuilds/restarts the control plane if its image changed, and recreates the realtime container so it starts with that key
//      (compose recreates a container only when its config changed)
//   3. asks the control plane to re-register every realtime='shared' project's tenant, which re-encrypts the stored settings
// Safe to run twice: step 1 is a no-op once the key exists, step 3 replaces tenants from the registry's own secrets each time.
// --rotate is refused (exit 1, .env untouched) unless REALTIME_ENABLED=1 in .env: with Realtime off no tenant would be re-encrypted.
// --rotate replaces an existing key with a fresh random one, then runs steps 2 and 3 (tenant settings are re-encrypted under it; a
//   run interrupted after step 1 is finished by running the script again, without --rotate: the new key is then already in .env).
// Prints no secret. --dry-run changes nothing.
import { randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeEnvAtomic } from './env-keys.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
const dryRun = process.argv.includes('--dry-run');
const rotate = process.argv.includes('--rotate');

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!existsSync(envPath)) fail('.env not found; run `node scripts/init-env.mjs` first.');

// latin1 round-trips every byte, so the lines we do not touch stay byte-for-byte identical
const text = readFileSync(envPath, 'latin1');
const lines = text.split('\n');
const valueOf = (name) => {
  const line = lines.find((l) => l.startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(name.length + 1).replace(/\r$/, '').replace(/^(['"])(.*)\1$/, '$2');
};

const existing = valueOf('REALTIME_DB_ENC_KEY');
if (existing !== undefined && existing !== '' && existing.length !== 16) {
  fail('.env has a REALTIME_DB_ENC_KEY that is not 16 characters (Realtime needs exactly 16 bytes); not touching it.');
}

// A rotation changes the key and then re-registers every tenant under it. With Realtime off nothing re-registers, so the stored tenant
// settings (if any) would stay encrypted under the OLD key while .env holds a new one: refuse before .env is touched.
if (rotate && valueOf('REALTIME_ENABLED') !== '1') {
  fail('--rotate refused: REALTIME_ENABLED is not 1 in .env, so nothing could re-register the tenants under a new key. Enable Realtime first (REALTIME_ENABLED=1 and COMPOSE_PROFILES=realtime in .env, then `docker compose up -d`), then run this again. .env was not changed.');
}

// 16 random alphanumerics = exactly 16 bytes for AES-128; same alphabet as init-env.mjs
const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const fresh = Array.from({ length: 16 }, () => chars[randomInt(chars.length)]).join('');

if (!existing || rotate) {
  const verb = existing ? 'replace' : 'append';
  if (dryRun) {
    console.log(`would ${verb} REALTIME_DB_ENC_KEY in .env`);
  } else {
    const idx = lines.findIndex((l) => l.startsWith('REALTIME_DB_ENC_KEY='));
    if (idx !== -1) {
      lines[idx] = `REALTIME_DB_ENC_KEY=${fresh}${lines[idx].endsWith('\r') ? '\r' : ''}`; // an empty line, or the key --rotate replaces
      writeEnvAtomic(envPath, lines.join('\n'));
    } else {
      const sep = text === '' || text.endsWith('\n') ? '' : '\n';
      writeEnvAtomic(envPath, `${text}${sep}REALTIME_DB_ENC_KEY=${fresh}\n`);
    }
    console.log(`${existing ? 'replaced' : 'appended'} REALTIME_DB_ENC_KEY in .env`);
  }
} else {
  console.log('REALTIME_DB_ENC_KEY already in .env; keeping it (this is a one-time migration; pass --rotate to replace the key)');
}

if (valueOf('REALTIME_ENABLED') !== '1') {
  console.log('REALTIME_ENABLED is not 1 in .env: Realtime is not in use, nothing to re-register. Done.');
  process.exit(0);
}
if (dryRun) {
  console.log('OK (dry run): would recreate realtime and re-register its tenants');
  process.exit(0);
}

const compose = (args, opts = {}) => spawnSync('docker', ['compose', ...args], { cwd: root, encoding: 'utf8', ...opts });

// the re-register route lives in the control plane image, so make sure the running one is current
const cp = compose(['up', '-d', '--build', '--wait', '--no-deps', 'controlplane'], { stdio: ['ignore', 'ignore', 'inherit'], encoding: undefined });
if (cp.status !== 0) fail('`docker compose up -d --build --wait --no-deps controlplane` failed; fix that and run this script again.');

const up = compose(['--profile', 'realtime', 'up', '-d', '--no-deps', 'realtime'], { stdio: ['ignore', 'ignore', 'inherit'], encoding: undefined });
if (up.status !== 0) fail('`docker compose --profile realtime up -d --no-deps realtime` failed; fix that and run this script again.');

// runs inside the controlplane container, so the bearer token never leaves it
const call = `fetch('http://127.0.0.1:8080/api/realtime/reregister',{method:'POST',headers:{authorization:'Bearer '+process.env.CONTROLPLANE_TOKEN}}).then(async r=>{console.log(r.status+' '+await r.text());process.exit(r.status===200?0:1)}).catch(e=>{console.log('error '+e.message);process.exit(1)})`;
const res = compose(['exec', '-T', 'controlplane', 'node', '-e', call]);
const out = (res.stdout ?? '').trim();
console.log(`control plane: ${out || (res.stderr ?? '').trim()}`);
if (res.status !== 0) fail('re-registering the tenants failed; run this script again once the cause is fixed (it is safe to repeat).');
const body = JSON.parse(out.slice(out.indexOf(' ') + 1));
if (body.failed.length > 0) fail(`${body.failed.length} tenant(s) failed to re-register; run this script again.`);
console.log(`done: ${body.registered.length} tenant(s) re-registered under the new key`);
