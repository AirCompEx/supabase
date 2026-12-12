// Preload (node --import) that answers the backup scripts' `docker` calls from a scripted daemon, so the scripts run unchanged.
// FAKE_SCENARIO: JSON file with containers, volumes and faults. FAKE_LOG: what happened is written there on exit.
import childProcess from 'node:child_process';
import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
const containers = scenario.containers ?? [];
const volumes = new Set(scenario.volumes ?? []);
const log = { calls: [], tars: [] };
const running = () => containers.filter((c) => c.running);
const byId = (x) => containers.find((c) => c.id === x || c.name === x);
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (stderr) => ({ status: 1, stdout: '', stderr });

function ps(args) {
  let list = args.includes('-a') || args.includes('-aq') ? containers : running();
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--filter') continue;
    const [kind, ...rest] = args[i + 1].split('=');
    if (kind === 'volume') list = list.filter((c) => (c.mounts ?? []).includes(rest[0]));
    else if (kind === 'label') list = list.filter((c) => (rest.length === 1 ? c.labels?.[rest[0]] !== undefined : c.labels?.[rest[0]] === rest[1]));
  }
  const f = args.indexOf('--format');
  const format = f < 0 ? '{{.ID}}' : args[f + 1];
  return ok(list.map((c) => format.replace(/\{\{\.ID\}\}/g, c.id).replace(/\{\{\.Names\}\}/g, c.name).replace(/\{\{\.Label "([^"]+)"\}\}/g, (_m, k) => c.labels?.[k] ?? '')).join('\n'));
}

function docker(args, opts) {
  const [cmd, sub] = args;
  if (cmd === 'compose') return ok(JSON.stringify({ name: 'multibase' }));
  if (cmd === 'image') return ok('sha256:image');
  if (cmd === 'network') return ok('');
  if (cmd === 'volume') {
    if (sub === 'inspect') return volumes.has(args[2]) ? ok(args[2]) : fail('no such volume');
    if (sub === 'create') volumes.add(args.at(-1));
    return ok('');
  }
  if (cmd === 'ps') return ps(args);
  if (cmd === 'stop' || cmd === 'start') {
    const names = args.slice(args[1] === '-t' ? 3 : 1);
    for (const x of names) {
      const c = byId(x);
      if (!c) return fail(`no such container ${x}`);
      c.running = cmd === 'start';
      // a create in flight: the control plane starts one more project container before it has actually gone
      if (cmd === 'stop' && c.service === 'controlplane' && scenario.createsWhileStopping) containers.push({ ...scenario.createsWhileStopping, running: true });
    }
    return ok('');
  }
  if (cmd === 'inspect') {
    const format = args[args.indexOf(args.includes('-f') ? '-f' : '--format') + 1];
    if (format.includes('ExitCode')) return ok('0');
    if (format.includes('Health')) return ok(scenario.health ?? 'healthy');
    return ok('{}');
  }
  if (cmd === 'run') {
    const entry = args[args.indexOf('--entrypoint') + 1];
    if (entry === 'tar' && args.includes('-cf')) {
      const volume = args[args.indexOf('-v') + 1].split(':')[0];
      log.tars.push({ volume, running: running().map((c) => c.name) });
      writeSync(opts.stdio[1], `archive of ${volume}`);
    }
    if (entry === 'node') return ok(JSON.stringify({ 'ref/name/index.ts': 'f'.repeat(64) }));
    return ok('');
  }
  return fail(`fake docker: unknown command ${args.join(' ')}`);
}

const real = childProcess.spawnSync;
childProcess.spawnSync = (command, args, opts) => {
  if (command !== 'docker') return real(command, args, opts);
  log.calls.push(args.join(' '));
  return docker(args, opts ?? {});
};
syncBuiltinESMExports();
// the scripts' waits between health polls
globalThis.setTimeout = (fn) => setImmediate(fn);
process.on('exit', () => writeFileSync(process.env.FAKE_LOG, JSON.stringify({ ...log, containers, volumes: [...volumes] })));
