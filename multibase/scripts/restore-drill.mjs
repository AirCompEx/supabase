#!/usr/bin/env node
// Proves a backup restores, without touching the running installation: the volumes go into a throwaway set, and a database and a
// Storage service are started on them in an --internal network with no published port. The control plane is NOT started (it holds
// the Docker socket and would act on the live containers of the same refs).
//
//   node scripts/restore-drill.mjs <backup directory>
//
// Checks: every restored function and object file matches the hashes recorded at backup time, every registry row decrypts with the
// backed-up master key, its database is there and its auth role logs in, and every Storage object is served with its content type,
// size and recorded content. Everything it created is removed.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId } from './install-containers.mjs';
import { docker, INVENTORIED, inventory, inventoryDiff, MANIFEST, must, VOLUMES } from './volumes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.argv[2]) {
  console.error('usage: node scripts/restore-drill.mjs <backup directory>');
  process.exit(2);
}
const dir = resolve(process.argv[2]);
const recorded = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')).inventory;
if (!INVENTORIED.every((v) => recorded?.[v])) {
  console.error(`${MANIFEST} records no file inventory (a backup made by an older backup.mjs): its contents cannot be verified`);
  process.exit(1);
}
const install = installId(root);
const image = `${install}-controlplane`;
const id = `mbdrill-${randomBytes(4).toString('hex')}`;
const net = `${id}-net`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the service definitions, resolved with the BACKED-UP .env; holds secrets, never printed
const cfg = JSON.parse(must(['compose', '--project-directory', root, '--env-file', join(dir, '.env'), '-f', join(root, 'compose.yaml'), 'config', '--format', 'json']));
const unescape = (s) => String(s).replaceAll('$$', '$');
const envOf = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, unescape(v ?? '')]));

// variables reach a container by NAME on the command line, with the values in docker's own environment
function run(name, serviceEnv, args) {
  const env = envOf(serviceEnv);
  return must(['run', '-d', '--name', name, '--network', net, ...Object.keys(env).flatMap((k) => ['-e', k]), ...args], { env: { ...process.env, ...env } });
}

// Runs inside the control plane image on the drill network: the control plane's own code reads the restored registry.
const VERIFY = `
const { existsSync, readdirSync } = await import('node:fs');
const { createHash } = await import('node:crypto');
const RECORDED = ${JSON.stringify(recorded['storage-data'])};
const load = (m) => import('/app/controlplane/dist/' + m + '.js');
const [{ loadConfig }, { createDb }, { Registry }] = await Promise.all(['config', 'db', 'registry'].map(load));
const cfg = loadConfig();
const db = createDb(cfg);
const registry = new Registry(db, new Map([[cfg.masterKeyId, cfg.masterKey]]), cfg.masterKeyId);
const problems = [], projects = [];
for (const row of await registry.list()) {
  const p = { ref: row.ref, name: row.name, status: row.status };
  projects.push(p);
  try {
    const secrets = registry.secretsOf(row);
    if (row.status === 'FAILED' || row.status === 'DELETING') continue;
    await db.withClient('auth_' + row.ref, secrets.passwords.auth, 'app_' + row.ref, async (c) => {
      p.users = Number((await c.query('select count(*) from auth.users')).rows[0].count);
    });
    p.functions = existsSync('/functions-data/' + row.ref) ? readdirSync('/functions-data/' + row.ref).sort().join(',') : '';
    if (row.storage === 'off') continue;
    const objects = await db.asAdmin('app_' + row.ref, async (c) =>
      (await c.query("select bucket_id, name, version, metadata->>'mimetype' as type, metadata->>'size' as size from storage.objects order by 1, 2")).rows);
    p.objects = objects.length;
    for (const o of objects) {
      const path = encodeURIComponent(o.bucket_id) + '/' + o.name.split('/').map(encodeURIComponent).join('/');
      const res = await fetch('http://storage:5000/object/authenticated/' + path, { headers: { authorization: 'Bearer ' + secrets.service_role_key, 'x-forwarded-host': row.ref + '.' + cfg.domain } });
      const body = Buffer.from(await res.arrayBuffer());
      const bytes = body.byteLength;
      // the file backend's layout on the volume: local (GLOBAL_S3_BUCKET)/<ref>/<bucket>/<name>/<version>
      const kept = RECORDED[['local', row.ref, o.bucket_id, o.name, o.version].join('/')];
      if (createHash('sha256').update(body).digest('hex') !== kept) problems.push(row.ref + ' ' + o.bucket_id + '/' + o.name + ': served content differs from the file recorded at backup time');
      const type = res.headers.get('content-type') ?? '';
      if (res.status !== 200 || String(bytes) !== o.size || !type.startsWith(o.type)) problems.push(row.ref + ' ' + o.bucket_id + ' object: status ' + res.status + ', ' + bytes + '/' + o.size + ' bytes, type ' + type + ' (want ' + o.type + ')');
    }
  } catch (e) {
    problems.push(row.ref + ': ' + e.message);
  }
}
await db.close();
console.log(JSON.stringify({ projects, problems }));
`;

const made = [];
try {
  const restore = spawnSync(process.execPath, [join(root, 'scripts', 'restore.mjs'), dir, '--project', id, '--image', image], { stdio: 'inherit' });
  if (restore.status !== 0) throw new Error('restore failed');
  // before any service touches the copies
  const differences = INVENTORIED.flatMap((v) => inventoryDiff(recorded[v], inventory(image, `${id}_${v}`)).map((l) => `${v}: ${l}`));
  if (differences.length > 0) throw new Error(`restored files differ from the backup's inventory:\n  ${differences.slice(0, 20).join('\n  ')}`);
  console.log(`files match the inventory: ${INVENTORIED.map((v) => `${v} ${Object.keys(recorded[v]).length}`).join(', ')}`);
  must(['network', 'create', '--internal', net]);

  const dbService = cfg.services.db;
  made.push(`${id}-db`);
  run(`${id}-db`, dbService.environment, ['--network-alias', 'db', '-v', `${id}_db-data:/var/lib/postgresql/data`, '-v', `${id}_db-config:/etc/postgresql-custom`, dbService.image, ...dbService.command.map(unescape)]);
  const ready = () => docker(['exec', `${id}-db`, 'pg_isready', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres']).code === 0;
  for (let i = 0; i < 90 && !ready(); i++) await sleep(2000);
  if (!ready()) throw new Error(`the restored database did not come up: ${docker(['logs', '--tail', '15', `${id}-db`]).err.slice(-600)}`);

  made.push(`${id}-storage`);
  run(`${id}-storage`, { ...cfg.services.storage.environment, ENABLE_IMAGE_TRANSFORMATION: 'false' }, ['--network-alias', 'storage', '-v', `${id}_storage-data:/var/lib/storage`, cfg.services.storage.image]);
  const up = () => docker(['exec', `${id}-storage`, 'wget', '-q', '--spider', 'http://127.0.0.1:5000/status']).code === 0;
  for (let i = 0; i < 60 && !up(); i++) await sleep(2000);
  if (!up()) throw new Error(`the restored Storage service did not come up: ${docker(['logs', '--tail', '15', `${id}-storage`]).out.slice(-600)}`);

  const env = envOf(cfg.services.controlplane.environment);
  made.push(`${id}-verify`);
  const out = must(
    ['run', '--rm', '-i', '--name', `${id}-verify`, '--network', net, '-v', `${id}_functions-data:/functions-data:ro`, ...Object.keys(env).flatMap((k) => ['-e', k]), image, 'node', '--input-type=module'],
    { env: { ...process.env, ...env }, input: VERIFY },
  );
  const report = JSON.parse(out.split('\n').at(-1));
  for (const p of report.projects) console.log(JSON.stringify(p));
  if (report.projects.length === 0) throw new Error('the restored registry has no project: nothing was proven');
  if (report.problems.length > 0) throw new Error(`restore check failed:\n  ${report.problems.join('\n  ')}`);
  console.log(`restore verified: ${report.projects.length} project(s)`);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  for (const c of made) docker(['rm', '-f', '-v', c]);
  docker(['network', 'rm', net]);
  for (const v of VOLUMES) docker(['volume', 'rm', `${id}_${v}`]);
  const left = docker(['volume', 'ls', '-q', '--filter', `name=${id}`]).out + docker(['ps', '-aq', '--filter', `name=${id}`]).out;
  if (left !== '') {
    console.error(`throwaway resources of ${id} are left over`);
    process.exitCode = 1;
  }
}
