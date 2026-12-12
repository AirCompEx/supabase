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
import { archiveName, docker, INVENTORIED, inventory, MANIFEST, must, sha256File, TAR_FLAGS, VOLUMES } from './volumes.mjs';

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

// running compose services of this installation as [id, service]
const running = () =>
  must(['ps', '--filter', `label=com.docker.compose.project=${install}`, '--format', '{{.ID}}\t{{.Label "com.docker.compose.service"}}'])
    .split('\n').filter(Boolean).map((l) => l.split('\t'));
const db = running().find(([, service]) => service === 'db')?.[0];
if (!db) throw new Error('the stack is not running (no db container); start it first: docker compose up -d');

// every running container that could still change what gets archived: this installation's services and project containers, and
// anything at all that mounts one of the volumes
function writers() {
  const found = new Map();
  const add = (rows) => rows.split('\n').filter(Boolean).forEach((l) => found.set(l.split('\t')[0], l.split('\t')[1]));
  const format = ['--format', '{{.ID}}\t{{.Names}}'];
  add(must(['ps', '--filter', `label=com.docker.compose.project=${install}`, ...format]));
  for (const v of VOLUMES) add(must(['ps', '--filter', `volume=${install}_${v}`, ...format]));
  for (const c of selectInstallContainers(install, { running: true }).remove) found.set(c.id, c.name);
  return found;
}

// what this run stopped, and so starts again: a paused project's containers were not running and stay stopped
const stopped = new Set();
function stop(ids, seconds) {
  if (ids.length === 0) return;
  ids.forEach((id) => stopped.add(id));
  must(['stop', '-t', seconds, ...ids]);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
let stoppedAt;
try {
  stoppedAt = Date.now();
  console.log('stopping the control plane, then everything else');
  // the control plane first: it creates project containers, so they are only listed once it is gone
  stop(running().filter(([, service]) => service === 'controlplane').map(([id]) => id), '30');
  stop([...new Set([...running().map(([id]) => id), ...selectInstallContainers(install, { running: true }).remove.map((c) => c.id)])].filter((id) => id !== db), '30');
  const left = [...writers()].filter(([id]) => id !== db);
  if (left.length > 0) throw new Error(`still running and able to write: ${left.map(([, name]) => name).join(', ')}; nothing was archived`);
  stop([db], '120');
  const exit = must(['inspect', '-f', '{{.State.ExitCode}}', db]);
  if (exit !== '0') throw new Error(`the database did not shut down cleanly (exit ${exit}); not taking a backup of it`);
  const restarted = [...writers()].map(([, name]) => name);
  if (restarted.length > 0) throw new Error(`started again while the database was stopping: ${restarted.join(', ')}; nothing was archived`);

  // what the restore drill compares the restored files against
  const contents = Object.fromEntries(INVENTORIED.map((v) => [v, inventory(image, `${install}_${v}`)]));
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
  writeFileSync(join(dir, MANIFEST), JSON.stringify({ install, createdAt: new Date().toISOString(), files, inventory: contents }, null, 2), { mode: 0o600 });
  console.log(`backup of "${install}" written to ${dir} (holds secrets and personal data)`);
} finally {
  const started = docker(['start', db]);
  if (started.code !== 0) console.error(`could not start the database again: ${started.err.slice(-300)}`);
  const health = () => docker(['inspect', '-f', '{{.State.Health.Status}}', db]).out;
  for (let i = 0; i < 60 && health() !== 'healthy'; i++) await new Promise((r) => setTimeout(r, 2000));
  const others = [...stopped].filter((id) => id !== db);
  const rest = others.length > 0 ? docker(['start', ...others]) : { code: 0 };
  const state = health();
  if (rest.code !== 0 || started.code !== 0 || state !== 'healthy') {
    if (state !== 'healthy') console.error(`the database is not healthy after 120 s (${state || 'no health status'}): docker logs ${install}-db-1`);
    console.error('THE STACK IS NOT FULLY RUNNING: run `docker compose up -d` and check `docker ps -a`');
    process.exitCode = 1;
  } else {
    console.log(`stack started again after ${Math.round((Date.now() - stoppedAt) / 1000)} s`);
  }
}
