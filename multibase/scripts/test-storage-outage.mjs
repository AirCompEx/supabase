#!/usr/bin/env node
// A create that fails while Storage is down, against the running stack. STOPS the shared Storage service for a few minutes (every
// project's /storage/v1 is down meanwhile) and restarts the control plane; Storage is started again whatever happens.
//
//   node scripts/test-storage-outage.mjs     (several minutes; creates and deletes two projects of its own)
//
// Proves: the rollback keeps the tenant, database and object files when it cannot confirm the purge; a delete, and a control-plane
// start, purge them once Storage is back; and a later start with Storage down does not claim to keep anything for a cleaned project.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId } from './install-containers.mjs';
import { api, containerOf, docker, eq, must, nameOf, psql, sleep, tusUpload, waitFor } from './stack.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CP = nameOf(containerOf('controlplane'));
const STORAGE = nameOf(containerOf('storage'));
if (!CP || !STORAGE) {
  console.error('stack is not running: docker compose up -d --build');
  process.exit(2);
}
const volume = `${installId(root)}_storage-data`;
const image = docker(['inspect', '-f', '{{.Config.Image}}', CP]).out;

// every file and directory of one project on the storage volume, seen without the Storage service
const onDisk = (ref) => {
  const r = docker(['run', '--rm', '--network', 'none', '-v', `${volume}:/s:ro`, '--entrypoint', 'find', image, '/s', '-type', 'f', '-path', `*/${ref}/*`]);
  must(r.code === 0, `find on ${volume}: ${r.err.slice(0, 200)}`);
  return r.out.split('\n').filter(Boolean).length;
};
const statusOf = (ref) => { const r = api('GET', `/api/projects/${ref}`); return r.status === 404 ? 'GONE' : r.json.status; };
const tenantRows = (ref) => psql('multibase_storage', `select count(*) from tenants where id='${ref}'`);
const databases = (ref) => psql('postgres', `select count(*) from pg_database where datname='app_${ref}'`);
const logsSince = (since) => { const l = docker(['logs', '--since', since, CP]); return `${l.out}\n${l.err}`; };
const now = () => new Date(Date.now() - 1000).toISOString();
const controlPlaneBack = () => waitFor('control plane back', () => { try { return api('GET', '/api/projects').status === 200; } catch { return false; } }, 90_000, 1000);
const startStorage = async () => {
  docker(['start', STORAGE]);
  await waitFor('storage healthy', () => docker(['inspect', '-f', '{{.State.Health.Status}}', STORAGE]).out === 'healthy' || undefined, 120_000, 2000);
};
const passed = (what) => console.log(`PASS  ${what}`);

const made = [];
let marker;
try {
  // two creates that cannot become healthy, each with a plain and a resumable object: as soon as the project's REST role exists it is
  // allowed no connection, so the database health probe never passes (stopping a container would race the first health check)
  for (const name of ['outage-delete', 'outage-restart']) {
    const r = api('POST', '/api/projects', { name, realtime: false, storage: true, functions: false });
    eq(r.status, 202, 'create');
    made.push(r.json.ref);
    const role = `pgrst_${r.json.ref}`;
    await waitFor(`role ${role}`, () => psql('postgres', `select count(*) from pg_roles where rolname='${role}'`) === '1' || undefined, 60_000, 50);
    psql('postgres', `alter role ${role} connection limit 0`);
  }
  const files = {};
  for (const ref of made) {
    const key = api('GET', `/api/projects/${ref}/keys`).json.service_role_key;
    const base = `http://${ref}.localhost/storage/v1`;
    const headers = { authorization: `Bearer ${key}` };
    await waitFor(`${ref} storage route`, async () => (await fetch(`${base}/bucket`, { headers }).catch(() => undefined))?.status === 200 || undefined, 60_000, 1000);
    eq((await fetch(`${base}/bucket`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"name":"docs"}' })).status, 200, 'create bucket');
    eq((await fetch(`${base}/object/docs/plain.txt`, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: 'plain object' })).status, 200, 'upload');
    await tusUpload(ref, key, 'docs', 'resumable.txt', 'resumable object');
    files[ref] = onDisk(ref);
    eq(files[ref], 3, 'files on disk (object, resumable object, its sidecar)');
    eq(statusOf(ref), 'CREATING', 'still being created while the objects were uploaded');
  }
  const [byDelete, byRestart] = made;

  const since = now();
  eq(docker(['stop', STORAGE]).code, 0, 'stop storage');
  for (const ref of made) await waitFor(`${ref} FAILED`, () => statusOf(ref) === 'FAILED' || undefined, 300_000, 3000);
  for (const ref of made) {
    must(logsSince(since).includes(`[LOUD] ${ref}: could not purge Storage objects`), `no [LOUD] line for ${ref}`);
    eq(databases(ref), '1', `database of ${ref} kept`);
    eq(tenantRows(ref), '1', `Storage tenant of ${ref} kept`);
    eq(onDisk(ref), files[ref], `object files of ${ref} kept`);
  }
  passed('failed create with Storage down: FAILED, [LOUD], tenant, database and object files kept');

  await startStorage();
  eq(api('DELETE', `/api/projects/${byDelete}`).status, 202, 'delete');
  await waitFor(`${byDelete} gone`, () => statusOf(byDelete) === 'GONE' || undefined, 180_000, 2000);
  eq(`${onDisk(byDelete)} ${tenantRows(byDelete)} ${databases(byDelete)}`, '0 0 0', 'files, tenant, database after delete');
  passed('delete once Storage is back: object files (sidecar included), tenant and database gone');

  eq(docker(['restart', CP]).code, 0, 'restart control plane');
  await controlPlaneBack();
  await waitFor(`${byRestart} purged by the startup reconcile`, () => databases(byRestart) === '0' || undefined, 240_000, 3000);
  eq(`${onDisk(byRestart)} ${tenantRows(byRestart)} ${statusOf(byRestart)}`, '0 0 FAILED', 'files, tenant, status after the restart');
  passed('control-plane start once Storage is back: object files, tenant and database gone, row stays FAILED');

  // The cleaned FAILED project is torn down again at every start. An unlabelled, never-started container of its name shows when the
  // reconcile has reached it: it comes after the ACTIVE projects, which must not be waited on while Storage is down.
  marker = `auth-${byRestart}`;
  eq(docker(['create', '--name', marker, '--network', 'none', image, 'true']).code, 0, 'marker container');
  eq(docker(['stop', STORAGE]).code, 0, 'stop storage');
  const restarted = now();
  eq(docker(['restart', CP]).code, 0, 'restart control plane');
  await controlPlaneBack();
  const serving = Date.now();
  await waitFor('the startup reconcile reaches the cleaned project', () => docker(['inspect', marker]).code !== 0 || undefined, 60_000, 1000);
  console.log(`reconcile passed the ACTIVE projects ${Math.round((Date.now() - serving) / 1000)} s after the control plane answered, Storage down`);
  await sleep(5000);
  must(!logsSince(restarted).split('\n').some((l) => l.includes(byRestart) && /\[LOUD\]|keeping/.test(l)), `a cleaned project is reported as kept: ${logsSince(restarted).split('\n').filter((l) => l.includes(byRestart)).join(' | ')}`);
  passed('control-plane start with Storage down: nothing claims to keep data for the cleaned project');

  eq(api('DELETE', `/api/projects/${byRestart}`).status, 202, 'delete with Storage down');
  await waitFor(`${byRestart} gone`, () => statusOf(byRestart) === 'GONE' || undefined, 180_000, 2000);
  passed('the cleaned project deletes while Storage is still down');
} catch (e) {
  console.error(`FAIL  ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  if (marker) docker(['rm', '-f', marker]);
  await startStorage().catch((e) => { console.error(`STORAGE IS NOT HEALTHY: ${e.message}; docker start ${STORAGE}`); process.exitCode = 1; });
  for (const ref of made) {
    try { if (statusOf(ref) !== 'GONE') api('DELETE', `/api/projects/${ref}`); } catch { /* best-effort cleanup */ }
  }
  // the start with Storage down skipped work for the ACTIVE projects: a fresh start does it
  docker(['restart', CP]);
  await controlPlaneBack().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
