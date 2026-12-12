#!/usr/bin/env node
// Cold backup of this installation: stops it, archives every data volume and .env into <dir>, starts it again.
//
//   node scripts/backup.mjs <dir>      <dir> must be new or empty
//
// Every project is offline while it runs. The result holds every secret and all personal data of every project: keep it like .env.
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId, selectInstallContainers } from './install-containers.mjs';
import { archiveName, docker, MANIFEST, must, sha256File, TAR_FLAGS, VOLUMES } from './volumes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2];
if (!target) {
  console.error('usage: node scripts/backup.mjs <new or empty directory>');
  process.exit(2);
}
const dir = resolve(target);
if (existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`${dir} is not empty; a backup never overwrites one`);
  process.exit(2);
}

const install = installId(root);
const image = `${install}-controlplane`;
must(['image', 'inspect', image, '--format', '{{.Id}}']);
for (const v of VOLUMES) must(['volume', 'inspect', `${install}_${v}`, '--format', '{{.Name}}']);
if (!existsSync(join(root, '.env'))) throw new Error('.env is missing: without MULTIBASE_MASTER_KEY the registry secrets are unreadable');

const services = must(['ps', '--filter', `label=com.docker.compose.project=${install}`, '--format', '{{.ID}}\t{{.Label "com.docker.compose.service"}}'])
  .split('\n').filter(Boolean).map((l) => l.split('\t'));
const db = services.find(([, service]) => service === 'db')?.[0];
if (!db) throw new Error('the stack is not running (no db container); start it first: docker compose up -d');
// only what runs now is started again: a paused project's containers stay stopped
const others = [...services.filter(([id]) => id !== db).map(([id]) => id), ...selectInstallContainers(install, { running: true }).remove.map((c) => c.id)];

mkdirSync(dir, { recursive: true, mode: 0o700 });
let stoppedAt;
try {
  stoppedAt = Date.now();
  console.log(`stopping ${others.length + 1} containers`);
  if (others.length > 0) must(['stop', '-t', '30', ...others]);
  must(['stop', '-t', '120', db]);
  const exit = must(['inspect', '-f', '{{.State.ExitCode}}', db]);
  if (exit !== '0') throw new Error(`the database did not shut down cleanly (exit ${exit}); not taking a backup of it`);

  const files = {};
  for (const v of VOLUMES) {
    const path = join(dir, archiveName(v));
    const fd = openSync(path, 'w', 0o600);
    try {
      must(['run', '--rm', '--network', 'none', '-v', `${install}_${v}:/v:ro`, '--entrypoint', 'tar', image, ...TAR_FLAGS, '-C', '/v', '-cf', '-', '.'], { stdio: ['ignore', fd, 'pipe'] });
    } finally {
      closeSync(fd);
    }
    files[archiveName(v)] = sha256File(path);
  }
  copyFileSync(join(root, '.env'), join(dir, '.env'));
  chmodSync(join(dir, '.env'), 0o600);
  files['.env'] = sha256File(join(dir, '.env'));
  // written last: a directory without it is not a finished backup
  writeFileSync(join(dir, MANIFEST), JSON.stringify({ install, createdAt: new Date().toISOString(), files }, null, 2), { mode: 0o600 });
  console.log(`backup of "${install}" written to ${dir} (holds secrets and personal data)`);
} finally {
  const started = docker(['start', db]);
  if (started.code !== 0) console.error(`could not start the database again: ${started.err.slice(-300)}`);
  for (let i = 0; i < 60 && docker(['inspect', '-f', '{{.State.Health.Status}}', db]).out !== 'healthy'; i++) await new Promise((r) => setTimeout(r, 2000));
  const rest = others.length > 0 ? docker(['start', ...others]) : { code: 0 };
  if (rest.code !== 0 || started.code !== 0) {
    console.error('THE STACK IS NOT FULLY RUNNING: run `docker compose up -d` and check `docker ps -a`');
    process.exitCode = 1;
  } else {
    console.log(`stack started again after ${Math.round((Date.now() - stoppedAt) / 1000)} s`);
  }
}
