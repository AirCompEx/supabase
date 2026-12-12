#!/usr/bin/env node
// Restores a scripts/backup.mjs directory into empty (or not yet existing) compose volumes. It never writes into a volume that
// holds anything and never replaces an existing .env.
//
//   node scripts/restore.mjs <dir>                    this installation's volumes and .env
//   node scripts/restore.mjs <dir> --project <name>   the volumes of another compose project name, .env left alone
//
// The stack must be down, and its per-project containers removed (README, "Restore").
import { closeSync, copyFileSync, existsSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId } from './install-containers.mjs';
import { archiveName, docker, MANIFEST, must, sha256File, TAR_FLAGS, VOLUMES } from './volumes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const projectArg = flag('--project');
const imageArg = flag('--image');
if (args.length !== 1) {
  console.error('usage: node scripts/restore.mjs <backup directory> [--project <name>] [--image <image with GNU tar>]');
  process.exit(2);
}
const dir = resolve(args[0]);

const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
// every part must be listed and match, before anything is created or written: a part with no checksum is unverified, not fine
for (const name of ['.env', ...VOLUMES.map(archiveName)]) {
  const sum = manifest.files?.[name];
  if (!/^[0-9a-f]{64}$/.test(sum ?? '')) throw new Error(`${MANIFEST} has no checksum for ${name}: the backup is incomplete or altered`);
  if (sha256File(join(dir, name)) !== sum) throw new Error(`${name} does not match its checksum in ${MANIFEST}: the backup is damaged`);
}

const project = projectArg ?? installId(root);
const image = imageArg ?? `${project}-controlplane`;
if (docker(['image', 'inspect', image]).code !== 0) throw new Error(`image ${image} is missing: docker compose build controlplane`);

const envPath = join(root, '.env');
if (!projectArg && existsSync(envPath) && sha256File(envPath) !== manifest.files['.env']) {
  throw new Error('.env differs from the one in the backup, and the restored data only works with the latter: move yours aside first');
}

const labels = (id) => ['--filter', `label=com.docker.compose.project=${id}`];
if (must(['ps', '-q', ...labels(project)]) !== '') throw new Error(`containers of "${project}" are running: docker compose down first`);

// every volume is checked before any is written
for (const v of VOLUMES) {
  const name = `${project}_${v}`;
  if (docker(['volume', 'inspect', name]).code !== 0) continue;
  const content = must(['run', '--rm', '--network', 'none', '-v', `${name}:/v:ro`, '--entrypoint', 'ls', image, '-A', '/v']);
  if (content !== '') throw new Error(`volume ${name} is not empty: this script never overwrites data`);
}

for (const v of VOLUMES) {
  const name = `${project}_${v}`;
  // the labels compose puts on its own volumes, so `up` adopts them without a warning
  if (docker(['volume', 'inspect', name]).code !== 0) {
    must(['volume', 'create', '--label', `com.docker.compose.project=${project}`, '--label', `com.docker.compose.volume=${v}`, name]);
  }
  const fd = openSync(join(dir, archiveName(v)), 'r');
  try {
    // the image's own empty directory may be copied into a fresh volume on first mount; the archive's ownership wins
    must(['run', '--rm', '-i', '--network', 'none', '-v', `${name}:/v`, '--entrypoint', 'tar', image, ...TAR_FLAGS, '-p', '-C', '/v', '-xf', '-'], { stdio: [fd, 'pipe', 'pipe'] });
  } finally {
    closeSync(fd);
  }
  console.log(`restored ${name}`);
}

if (!projectArg && !existsSync(envPath)) {
  copyFileSync(join(dir, '.env'), envPath);
  console.log('restored .env');
}
console.log(projectArg ? 'done (.env not touched)' : 'done: docker compose up -d --build');
