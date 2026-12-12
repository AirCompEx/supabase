#!/usr/bin/env node
// Full teardown: removes the per-project containers, THEN runs `docker compose down -v`.
// `docker compose down -v` alone leaves auth-<ref> / rest-<ref> / functions-<ref> running: the control plane creates them through the
// Docker API, so they are not compose services (controlplane/src/containers.ts labels every one with multibase.project=<ref>).
//
//   node scripts/teardown.mjs          dry run: lists what it would remove, changes nothing
//   node scripts/teardown.mjs --yes    removes the project containers, runs `docker compose down -v` (DELETES ALL VOLUMES: databases,
//                                      Storage objects, function sources, registry), verifies no project container is left
// Exits non-zero if anything fails or a project container remains. Prints no secret.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const yes = process.argv.includes('--yes');

const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });

// the label every per-project container carries (containers.ts), cross-checked against the name pattern so a stray container that
// merely has the label (or the name) is not removed by accident
const NAME_RE = /^(auth|rest|functions)-[a-z]{10}$/;
function projectContainers() {
  const r = docker(['ps', '-a', '--filter', 'label=multibase.project', '--format', '{{.ID}}\t{{.Names}}\t{{.Label "multibase.project"}}']);
  if (r.status !== 0) {
    console.error(`docker ps failed: ${r.stderr.trim().slice(0, 300)}`);
    process.exit(1);
  }
  const rows = r.stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  const ok = rows.filter(([, name, ref]) => NAME_RE.test(name) && name.endsWith(`-${ref}`));
  for (const [id, name] of rows.filter((x) => !ok.includes(x))) console.log(`  skipping ${name} (${id.slice(0, 12)}): labelled multibase.project but its name is not <auth|rest|functions>-<ref>`);
  return ok.map(([id, name]) => ({ id, name }));
}

const found = projectContainers();
console.log(`${found.length} project container(s):${found.length ? '\n  ' + found.map((c) => c.name).join('\n  ') : ' none'}`);

if (!yes) {
  console.log('\ndry run: nothing changed. Re-run with --yes to remove them and then run `docker compose down -v` (deletes all data volumes).');
  process.exit(0);
}

if (found.length > 0) {
  const rm = docker(['rm', '-f', ...found.map((c) => c.id)]);
  if (rm.status !== 0) {
    console.error(`docker rm failed: ${rm.stderr.trim().slice(0, 300)}`);
    process.exit(1);
  }
}

const down = spawnSync('docker', ['compose', 'down', '-v'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
if (down.status !== 0) {
  console.error('`docker compose down -v` failed');
  process.exit(1);
}

const left = projectContainers();
if (left.length > 0) {
  console.error(`FAILED: ${left.length} project container(s) still exist: ${left.map((c) => c.name).join(', ')}`);
  process.exit(1);
}
console.log('done: no project container left');
