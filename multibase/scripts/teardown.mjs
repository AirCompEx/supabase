#!/usr/bin/env node
// Full teardown: removes the per-project containers, THEN runs `docker compose down -v`.
// `docker compose down -v` alone leaves auth-<ref> / rest-<ref> / functions-<ref> running: the control plane creates them through the
// Docker API, so they are not compose services (controlplane/src/containers.ts labels every one with multibase.project=<ref>).
//
//   node scripts/teardown.mjs          dry run: lists what it would remove (and what it skips, and why), changes nothing
//   node scripts/teardown.mjs --yes    removes the project containers, runs `docker compose down -v` (DELETES ALL VOLUMES: databases,
//                                      Storage objects, function sources, registry), verifies no project container is left
// Only THIS installation's containers are touched (the daemon may host others): see scripts/teardown-select.mjs.
// Exits non-zero if anything fails or a project container remains. Prints no secret.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId, selectInstallContainers } from './install-containers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const yes = process.argv.includes('--yes');

const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

// the docker queries and the selection rule live in scripts/install-containers.mjs and scripts/teardown-select.mjs
const guarded = (fn) => {
  try {
    return fn();
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
};
const install = guarded(() => installId(root));

function projectContainers(report) {
  const { remove, skipped } = guarded(() => selectInstallContainers(install));
  if (report) for (const c of skipped) console.log(`  skipping ${c.name} (${c.id.slice(0, 12)}): ${c.reason}`);
  return remove;
}

console.log(`installation: compose project "${install}"`);
const found = projectContainers(true);
console.log(`${found.length} project container(s) of this installation:${found.length ? '\n  ' + found.map((c) => c.name).join('\n  ') : ' none'}`);

if (!yes) {
  console.log('\ndry run: nothing changed. Re-run with --yes to remove them and then run `docker compose down -v` (deletes all data volumes).');
  process.exit(0);
}

if (found.length > 0) {
  const rm = docker(['rm', '-f', ...found.map((c) => c.id)]);
  if (rm.status !== 0) fail(`docker rm failed: ${rm.stderr.trim().slice(0, 300)}`);
}

const down = spawnSync('docker', ['compose', 'down', '-v'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
if (down.status !== 0) fail('`docker compose down -v` failed');

const left = projectContainers(false);
if (left.length > 0) fail(`FAILED: ${left.length} project container(s) still exist: ${left.map((c) => c.name).join(', ')}`);
console.log('done: no project container left');
