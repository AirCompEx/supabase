// Which per-project containers on the Docker daemon belong to THIS installation, asked of the live daemon. Shared by
// scripts/teardown.mjs (which removes them) and scripts/test-e2e.mjs --recovery (which restarts only them). The selection rule itself is
// the pure one in scripts/teardown-select.mjs: the install label, or for containers made before that label existed, this installation's
// multibase-apps network. Throws on a docker failure (callers decide what that means).
import { spawnSync } from 'node:child_process';
import { networkMembers, parsePs, PS_FORMAT, selectProjectContainers } from './teardown-select.mjs';

const docker = (args) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// this installation = the compose project this checkout defines (`name:` in compose.yaml, or -p / COMPOSE_PROJECT_NAME)
export function installId(root) {
  const out = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`docker compose config failed: ${(out.stderr ?? '').trim().slice(0, 300)}`);
  const name = JSON.parse(out.stdout).name;
  if (typeof name !== 'string' || name === '') throw new Error('could not read the compose project name');
  return name;
}

// members of THIS compose project's multibase-apps network (matched by the compose labels, not by the network's fixed name)
export function appsNetwork(id) {
  const ls = docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${id}`, '--filter', 'label=com.docker.compose.network=multibase-apps', '--format', '{{.ID}}\t{{.Name}}']);
  if (ls.status !== 0) throw new Error(`docker network ls failed: ${ls.stderr.trim().slice(0, 300)}`);
  const merged = networkMembers('null');
  for (const line of ls.stdout.split('\n').filter(Boolean)) {
    const [netId, netName] = line.split('\t');
    const ins = docker(['network', 'inspect', netId, '--format', '{{json .Containers}}']);
    if (ins.status !== 0) throw new Error(`docker network inspect failed: ${ins.stderr.trim().slice(0, 300)}`);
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

// { remove, skipped } for the installation `install`; `running` limits the listing to running containers (docker ps without -a)
export function selectInstallContainers(install, { running = false } = {}) {
  const r = docker(['ps', ...(running ? [] : ['-a']), '--filter', 'label=multibase.project', '--format', PS_FORMAT]);
  if (r.status !== 0) throw new Error(`docker ps failed: ${r.stderr.trim().slice(0, 300)}`);
  // only containers made before the install label existed need the network lookup
  const rows = parsePs(r.stdout).map((c) => (c.install === '' ? { ...c, networks: configuredNetworks(c.id) } : c));
  return selectProjectContainers(rows, install, appsNetwork(install));
}
