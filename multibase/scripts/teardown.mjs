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
import { networkMembers, parsePs, PS_FORMAT, selectProjectContainers } from './teardown-select.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const yes = process.argv.includes('--yes');

const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

// this installation = the compose project this checkout defines (`name:` in compose.yaml, or -p / COMPOSE_PROJECT_NAME)
function installId() {
  const r = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) fail(`docker compose config failed: ${(r.stderr ?? '').trim().slice(0, 300)}`);
  const name = JSON.parse(r.stdout).name;
  if (typeof name !== 'string' || name === '') fail('could not read the compose project name');
  return name;
}

// members of THIS compose project's multibase-apps network (matched by the compose labels, not by the network's fixed name)
function appsNetwork(id) {
  const ls = docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${id}`, '--filter', 'label=com.docker.compose.network=multibase-apps', '--format', '{{.ID}}\t{{.Name}}']);
  if (ls.status !== 0) fail(`docker network ls failed: ${ls.stderr.trim().slice(0, 300)}`);
  const merged = networkMembers('null');
  for (const line of ls.stdout.split('\n').filter(Boolean)) {
    const [netId, netName] = line.split('\t');
    const ins = docker(['network', 'inspect', netId, '--format', '{{json .Containers}}']);
    if (ins.status !== 0) fail(`docker network inspect failed: ${ins.stderr.trim().slice(0, 300)}`);
    const m = networkMembers(ins.stdout.trim(), [netName]);
    m.ids.forEach((x) => merged.ids.add(x));
    m.names.forEach((x) => merged.names.add(x));
    m.networkNames.forEach((x) => merged.networkNames.add(x));
  }
  return merged;
}

// networks a container is configured on, by name: also true of a STOPPED container (a paused project), which is not in the
// network's member list
function configuredNetworks(containerId) {
  const r = docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', containerId]);
  if (r.status !== 0) return [];
  try {
    return Object.keys(JSON.parse(r.stdout.trim()) ?? {});
  } catch {
    return [];
  }
}

const install = installId();

function projectContainers(report) {
  const r = docker(['ps', '-a', '--filter', 'label=multibase.project', '--format', PS_FORMAT]);
  if (r.status !== 0) fail(`docker ps failed: ${r.stderr.trim().slice(0, 300)}`);
  // only containers made before the install label existed need the network lookup
  const rows = parsePs(r.stdout).map((c) => (c.install === '' ? { ...c, networks: configuredNetworks(c.id) } : c));
  const { remove, skipped } = selectProjectContainers(rows, install, appsNetwork(install));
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
