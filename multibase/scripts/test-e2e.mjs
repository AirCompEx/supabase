#!/usr/bin/env node
// End-to-end test against the running stack (plain Node, no dependencies).
// The control-plane API is called through `docker exec` into the controlplane container, so no secret is read or printed here;
// the dashboard path (Caddy basic auth) is checked too when DASHBOARD_PASSWORD is set in the environment.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function docker(args, input) {
  const r = spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
const containerOf = (service) =>
  execFileSync('docker', ['ps', '-q', '--filter', `label=com.docker.compose.service=${service}`, '--filter', 'label=com.docker.compose.project=multibase'], { encoding: 'utf8' }).trim().split('\n')[0];

const CP = containerOf('controlplane');
const DB = containerOf('db');
const STORAGE = containerOf('storage');
if (!CP || !DB || !STORAGE) {
  console.error('stack is not running: docker compose up -d --build');
  process.exit(2);
}

const CP_SCRIPT = `
const [m, p, b] = process.argv.slice(1);
fetch('http://127.0.0.1:8080' + p, { method: m, headers: { authorization: 'Bearer ' + process.env.CONTROLPLANE_TOKEN, 'content-type': 'application/json' }, body: b || undefined })
  .then(async (r) => { console.log(JSON.stringify({ status: r.status, body: await r.text() })); });`;

function api(method, path, body) {
  const r = docker(['exec', CP, 'node', '-e', CP_SCRIPT, method, path, body ? JSON.stringify(body) : ''], undefined);
  if (r.code !== 0) throw new Error(`api call failed: ${r.err.slice(0, 200)}`);
  const parsed = JSON.parse(r.out);
  let json;
  try { json = JSON.parse(parsed.body); } catch { json = undefined; }
  return { status: parsed.status, json };
}

// code run inside the controlplane container, so it can reach the control network (storage admin port, Caddy admin socket)
function inCp(code) {
  const r = docker(['exec', CP, 'node', '-e', code]);
  if (r.code !== 0) throw new Error(r.err.slice(0, 300));
  return r.out;
}

function psql(db, sql) {
  const r = docker(['exec', DB, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atqc', sql]);
  if (r.code !== 0) throw new Error(`psql: ${r.err.slice(0, 300)}`);
  return r.out;
}

async function http(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, text, json };
}
const jsonHeaders = (extra = {}) => ({ 'content-type': 'application/json', ...extra });

async function waitFor(label, fn, timeoutMs = 180_000, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    if (typeof detail === 'string' && detail.startsWith('skipped')) results.push({ name, ok: true, skipped: true, detail });
    else results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}
function must(cond, msg) { if (!cond) throw new Error(msg); }
const eq = (got, want, what) => must(got === want, `${what}: expected ${want}, got ${got}`);
const oneOf = (got, wants, what) => must(wants.includes(got), `${what}: expected ${wants.join('/')}, got ${got}`);

const statusOf = (ref) => { const r = api('GET', `/api/projects/${ref}`); return r.status === 404 ? 'GONE' : r.json.status; };
const waitStatus = (ref, want, ms) => waitFor(`${ref} ${want}`, () => (statusOf(ref) === want ? true : undefined), ms);

const envFile = Object.fromEntries(
  readFileSync(join(root, '.env'), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^'|'$/g, '')]),
);

const REALTIME = envFile.REALTIME_ENABLED === '1';

// Minimal Phoenix-protocol client: joins one channel, optionally runs `trigger` once joined, returns what arrived.
function wsSession(ref, apikey, trigger, waitMs = 9000) {
  return new Promise((resolve) => {
    const seen = [];
    const ws = new WebSocket(`ws://${ref}.localhost/realtime/v1/websocket?apikey=${apikey}&vsn=1.0.0`);
    let n = 0;
    const send = (event, payload) => ws.send(JSON.stringify({ topic: 'realtime:room', event, payload, ref: String(++n) }));
    let joined = false;
    ws.onopen = () => send('phx_join', { config: { broadcast: { self: true }, postgres_changes: [{ event: '*', schema: 'public', table: 'rt_e2e' }] } });
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.event === 'phx_reply' && d.payload?.status === 'ok' && !joined) {
        joined = true;
        seen.push('joined');
        send('broadcast', { type: 'broadcast', event: 'hi', payload: { a: 1 } });
        setTimeout(() => trigger?.(), 3000);
      }
      if (d.event === 'broadcast') seen.push('broadcast');
      if (d.event === 'postgres_changes') seen.push(`pg:${d.payload?.data?.type}`);
      if (d.event === 'phx_reply' && d.payload?.status === 'error') seen.push('join-error');
    };
    ws.onerror = () => seen.push('socket-error');
    ws.onclose = () => seen.push('closed');
    setTimeout(() => { try { ws.close(); } catch { /* already closed */ } resolve(seen); }, waitMs);
  });
}

const created = [];
async function createProject(name, flags) {
  const r = api('POST', '/api/projects', { name, realtime: REALTIME, storage: true, functions: false, ...flags });
  eq(r.status, 202, 'POST /api/projects');
  const keys = ['ref', 'name', 'status', 'realtime', 'storage', 'functions', 'pooler', 'created_at', 'updated_at', 'url'];
  for (const k of keys) must(k in r.json, `project JSON lacks ${k}`);
  eq(r.json.url, `http://${r.json.ref}.localhost`, 'project url');
  created.push(r.json.ref);
  return r.json.ref;
}

const A = { ref: '', token: '', userId: '', email: `a-${Date.now()}@example.com`, anon: '', service: '' };
const B = { ref: '', anon: '', service: '' };
const url = (p, path) => `http://${p.ref}.localhost${path}`;
const PW = 'Passw0rd!-e2e-test';

try {
  await check('dashboard: unauthenticated request is refused', async () => {
    const r = await http('http://studio.localhost/api/projects');
    eq(r.status, 401, 'studio.localhost without credentials');
  });
  await check('dashboard: basic auth + bearer injection (needs DASHBOARD_PASSWORD env)', async () => {
    const pw = process.env.DASHBOARD_PASSWORD;
    if (!pw) return 'skipped: DASHBOARD_PASSWORD not set';
    const auth = 'Basic ' + Buffer.from(`${envFile.DASHBOARD_USERNAME ?? 'admin'}:${pw}`).toString('base64');
    const r = await http('http://studio.localhost/api/projects', { headers: { authorization: auth } });
    eq(r.status, 200, 'GET /api/projects through Caddy');
    must(Array.isArray(r.json), 'body is a list');
    const wrong = await http('http://studio.localhost/api/projects', { headers: { authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') } });
    eq(wrong.status, 401, 'wrong dashboard password');
  });
  await check('api: unauthenticated call is refused', async () => {
    const out = inCp("fetch('http://127.0.0.1:8080/api/projects').then(r=>console.log(r.status))");
    eq(out, '401', 'GET /api/projects without bearer');
  });

  await check('create projects A and B (API, 202) and wait ACTIVE + healthy', async () => {
    A.ref = await createProject('e2e-a', {});
    B.ref = await createProject('e2e-b', {});
    for (const p of [A, B]) {
      await waitStatus(p.ref, 'ACTIVE', 240_000);
      const h = api('GET', `/api/projects/${p.ref}/health`).json;
      must(h.ok === true, `health not ok: ${JSON.stringify(h.services)}`);
      for (const k of ['database', 'auth', 'rest', 'realtime', 'storage', 'functions']) must(typeof h.services[k]?.enabled === 'boolean' && 'detail' in h.services[k], `health.${k} shape`);
      const k = api('GET', `/api/projects/${p.ref}/keys`).json;
      p.anon = k.anon_key;
      p.service = k.service_role_key;
    }
    return `${A.ref}, ${B.ref}`;
  });

  await check('A: sign up a user via http://<ref>.localhost/auth/v1/signup', async () => {
    const r = await http(url(A, '/auth/v1/signup'), { method: 'POST', headers: jsonHeaders({ apikey: A.anon }), body: { email: A.email, password: PW } });
    eq(r.status, 200, 'signup');
    must(r.json.access_token, 'no access_token (autoconfirm)');
    A.token = r.json.access_token;
    A.userId = r.json.user.id;
  });
  await check("A's token -> A rest is 200", async () => {
    eq((await http(url(A, '/rest/v1/'), { headers: { authorization: `Bearer ${A.token}`, apikey: A.anon } })).status, 200, 'A rest');
  });
  await check("A's token -> B rest is 401", async () => {
    eq((await http(url(B, '/rest/v1/'), { headers: { authorization: `Bearer ${A.token}`, apikey: B.anon } })).status, 401, 'B rest with A token');
  });
  await check("A's token -> B auth /user is 403", async () => {
    const r = await http(url(B, '/auth/v1/user'), { headers: { authorization: `Bearer ${A.token}`, apikey: B.anon } });
    oneOf(r.status, [401, 403], 'B auth /user with A token');
    return `status ${r.status}`;
  });
  await check("A's user cannot log in on B", async () => {
    const r = await http(url(B, '/auth/v1/token?grant_type=password'), { method: 'POST', headers: jsonHeaders({ apikey: B.anon }), body: { email: A.email, password: PW } });
    oneOf(r.status, [400, 401, 403], 'login on B');
    must(!r.json?.access_token, 'got a token on B');
    return `status ${r.status}`;
  });

  await check('roles: no SET/USAGE path to a superuser or another project role; login-role list', async () => {
    const bad = psql('postgres', `select r.rolname || ' -> ' || s.rolname from pg_roles r, pg_roles s
      where r.rolname ~ '^(auth|pgrst|stor|rt|fn|dash)_[a-z]{10}$'
        and (s.rolsuper or (s.rolname ~ '^(auth|pgrst|stor|rt|fn|dash)_[a-z]{10}$' and right(s.rolname, 10) <> right(r.rolname, 10)))
        and (pg_has_role(r.oid, s.oid, 'SET') or pg_has_role(r.oid, s.oid, 'USAGE'))`);
    eq(bad, '', 'forbidden role paths');
    const n = Number(psql('postgres', "select count(*) from pg_roles where rolname ~ '^(auth|pgrst|stor)_[a-z]{10}$'"));
    must(n >= 6, `expected >= 6 project roles, found ${n}`);
    const logins = psql('postgres', 'select rolname from pg_roles where rolcanlogin order by 1').split('\n');
    const stray = logins.filter((r) => !/^(auth|pgrst|stor|rt|fn)_[a-z]{10}$/.test(r) && !['supabase_admin', 'pgbouncer', 'multibase_cp'].includes(r));
    eq(stray.join(','), '', 'unexpected LOGIN roles');
    return `${n} project roles, ${logins.length} login roles`;
  });
  await check('roles: SET ROLE supabase_admin fails; A role cannot connect to app_B; no superuser password in project containers', async () => {
    const uri = JSON.parse(docker(['inspect', `rest-${A.ref}`]).out)[0].Config.Env.find((e) => e.startsWith('PGRST_DB_URI=')).slice(13);
    const pass = decodeURIComponent(new URL(uri).password);
    const run = (user, dbn, sql) => docker(['exec', '-e', `PGPASSWORD=${pass}`, DB, 'psql', '-U', user, '-h', '127.0.0.1', '-d', dbn, '-Atqc', sql]);
    const setRole = run(`pgrst_${A.ref}`, `app_${A.ref}`, 'set role supabase_admin');
    must(setRole.code !== 0 && /permission denied/.test(setRole.err), `SET ROLE supabase_admin: ${setRole.err}`);
    const cross = run(`pgrst_${A.ref}`, `app_${B.ref}`, 'select 1');
    must(cross.code !== 0 && /permission denied for database/.test(cross.err), `cross-db connect: ${cross.err}`);
    const secrets = [envFile.DB_SUPERUSER_PASSWORD, envFile.PGBOUNCER_PASSWORD].filter(Boolean);
    must(secrets.length === 2, '.env lacks the passwords to compare against');
    for (const name of [`auth-${A.ref}`, `rest-${A.ref}`, `auth-${B.ref}`, `rest-${B.ref}`]) {
      const env = docker(['inspect', name]).out;
      for (const s of secrets) must(!env.includes(s), `${name} environment holds a superuser/pgbouncer password`);
    }
  });
  await check('network: a container on multibase-apps cannot reach caddy admin, controlplane, storage admin', async () => {
    const run = (host, port) => docker(['run', '--rm', '--network', 'multibase-apps', 'caddy:2.11.9', 'sh', '-c', `nc -z -w 2 ${host} ${port} && echo OPEN || echo CLOSED`]).out;
    // positive controls first: the probe itself must be able to say OPEN
    eq(run('caddy', 80), 'OPEN', 'control: caddy:80 from multibase-apps');
    eq(run('db', 5432), 'OPEN', 'control: db:5432 from multibase-apps');
    const probes = { 'controlplane:8080': run('controlplane', 8080), 'storage:5001': run('storage', 5001), 'storage:5000': run('storage', 5000), 'caddy:2019': run('caddy', 2019) };
    for (const [k, v] of Object.entries(probes)) eq(v, 'CLOSED', `${k} from multibase-apps`);
  });

  let objectFiles = 0;
  await check('storage: A creates a bucket; A key on B storage fails; user uploads an object', async () => {
    const mk = await http(url(A, '/storage/v1/bucket'), { method: 'POST', headers: jsonHeaders({ authorization: `Bearer ${A.service}` }), body: { name: 'docs', public: false } });
    eq(mk.status, 200, 'create bucket on A');
    const cross = await http(url(B, '/storage/v1/bucket'), { headers: { authorization: `Bearer ${A.service}` } });
    must(cross.status >= 400, `A service key listed B buckets (${cross.status})`);
    const crossUser = await http(url(B, '/storage/v1/bucket'), { headers: { authorization: `Bearer ${A.token}` } });
    must(crossUser.status >= 400, `A user token listed B buckets (${crossUser.status})`);
    psql(`app_${A.ref}`, "create policy e2e_insert on storage.objects for insert to authenticated with check (bucket_id = 'docs')");
    const up = await http(url(A, '/storage/v1/object/docs/hello.txt'), { method: 'POST', headers: { authorization: `Bearer ${A.token}`, 'content-type': 'text/plain' }, body: 'hello from user A' });
    eq(up.status, 200, `user upload (${up.text.slice(0, 120)})`);
    const owner = psql(`app_${A.ref}`, "select owner_id from storage.objects where bucket_id='docs'");
    eq(owner, A.userId, 'object owner_id');
    objectFiles = Number(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -type f -path '*${A.ref}*' | wc -l`]).out);
    must(objectFiles >= 1, `no object file for ${A.ref} on the storage volume (layout changed?)`);
    return `${objectFiles} file(s) on disk`;
  });

  await check('realtime: A broadcast + Postgres Changes work through its own tenant; A key on B is rejected', async () => {
    if (!REALTIME) return 'skipped: realtime not enabled in .env';
    psql(`app_${A.ref}`, 'create table public.rt_e2e(id serial primary key, v text); grant select on public.rt_e2e to anon; alter publication supabase_realtime add table public.rt_e2e');
    const got = await wsSession(A.ref, A.anon, () => psql(`app_${A.ref}`, "insert into public.rt_e2e(v) values ('x')"));
    must(got.includes('joined') && got.includes('broadcast'), `A broadcast round trip: ${got.join(',')}`);
    must(got.includes('pg:INSERT'), `A Postgres Changes event missing: ${got.join(',')}`);
    const cross = await wsSession(B.ref, A.anon, undefined, 4000);
    must(!cross.includes('joined'), `A's anon key joined a channel on B: ${cross.join(',')}`);
    return `A: ${got.join(',')}; A key on B: ${cross.join(',') || 'nothing'}`;
  });

  await check('pause -> 503 -> resume -> 200', async () => {
    eq(api('POST', `/api/projects/${B.ref}/pause`).status, 202, 'pause');
    await waitStatus(B.ref, 'PAUSED', 60_000);
    eq((await http(url(B, '/rest/v1/'))).status, 503, 'paused project');
    eq((await http(url(A, '/rest/v1/'), { headers: { apikey: A.anon } })).status, 200, 'A while B paused');
    eq(api('POST', `/api/projects/${B.ref}/resume`).status, 202, 'resume');
    await waitStatus(B.ref, 'ACTIVE', 180_000);
    eq((await http(url(B, '/rest/v1/'))).status, 200, 'resumed project');
  });

  await check('per-user erasure leaves no rows (auth.*, audit log, storage objects, files)', async () => {
    const before = Number(psql(`app_${A.ref}`, `select count(*) from auth.users where id='${A.userId}'`));
    eq(before, 1, 'user exists before');
    must(Number(psql(`app_${A.ref}`, `select count(*) from auth.audit_log_entries where payload::text like '%${A.userId}%'`)) > 0, 'no audit entries before erasure (test would be vacuous)');
    must(Number(psql(`app_${A.ref}`, `select count(*) from auth.identities where user_id='${A.userId}'`)) > 0, 'no identity before erasure');
    const r = api('DELETE', `/api/projects/${A.ref}/users/${A.userId}`);
    eq(r.status, 200, `erasure (${JSON.stringify(r.json)})`);
    eq(Number(psql(`app_${A.ref}`, `select count(*) from auth.users where id='${A.userId}'`)), 0, 'auth.users rows');
    const cols = psql(`app_${A.ref}`, "select table_name || '.' || column_name from information_schema.columns where table_schema='auth' and column_name in ('user_id','email','phone','ip_address')").split('\n');
    let scanned = 0;
    for (const tc of cols) {
      const [t, c] = tc.split('.');
      if (c !== 'user_id' && c !== 'email') continue;
      const pred = c === 'user_id' ? `user_id::text='${A.userId}'` : `email::text='${A.email}'`;
      eq(Number(psql(`app_${A.ref}`, `select count(*) from auth."${t}" where ${pred}`)), 0, `auth.${t}.${c}`);
      scanned++;
    }
    eq(Number(psql(`app_${A.ref}`, `select count(*) from auth.audit_log_entries where payload::text like '%${A.userId}%' or payload::text like '%${A.email}%'`)), 0, 'audit_log_entries mentioning the user');
    eq(Number(psql(`app_${A.ref}`, `select count(*) from storage.objects where owner_id='${A.userId}'`)), 0, 'storage.objects rows');
    const files = Number(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -type f -path '*${A.ref}*' | wc -l`]).out);
    must(files < objectFiles, `object file still on disk (${files} of ${objectFiles})`);
    return `${scanned} user_id/email columns scanned, plus audit payloads`;
  });

  await check('crash during create: restart control plane mid-create -> clean outcome, no orphans', async () => {
    const ref = await createProject('e2e-crash', {});
    // kill as soon as the project database exists, i.e. between create steps 2 and 6
    await waitFor('app database to appear', () => psql('postgres', `select count(*) from pg_database where datname='app_${ref}'`) === '1' || undefined, 60_000, 150);
    const atKill = psql('multibase', `select status from projects where ref='${ref}'`);
    docker(['kill', CP]);
    docker(['start', CP]);
    must(atKill === 'CREATING', `create had already finished at kill time (${atKill}); crash window missed`);
    await waitFor('control plane back', () => { try { return api('GET', '/api/projects').status === 200; } catch { return false; } }, 90_000);
    await waitFor(`${ref} settled`, () => ['ACTIVE', 'FAILED'].includes(statusOf(ref)) || undefined, 240_000);
    const st = statusOf(ref);
    if (st === 'FAILED') {
      eq(psql('postgres', `select count(*) from pg_database where datname='app_${ref}'`), '0', 'orphan database');
      eq(psql('postgres', `select count(*) from pg_roles where rolname like '%\\_${ref}'`), '0', 'orphan roles');
      eq(docker(['ps', '-aq', '--filter', `label=multibase.project=${ref}`]).out, '', 'orphan containers');
    }
    api('DELETE', `/api/projects/${ref}`);
    await waitStatus(ref, 'GONE', 180_000);
    return `status at kill: ${atKill}; settled as ${st}`;
  });

  const projectsToDelete = [A, B];
  for (const p of projectsToDelete) {
    await check(`delete ${p === A ? 'A' : 'B'}: no database, role, container, route, tenant or object file left`, async () => {
      eq(api('DELETE', `/api/projects/${p.ref}`).status, 202, 'delete');
      await waitStatus(p.ref, 'GONE', 180_000);
      eq(psql('postgres', `select count(*) from pg_database where datname='app_${p.ref}'`), '0', 'database');
      eq(psql('postgres', `select count(*) from pg_roles where rolname like '%\\_${p.ref}'`), '0', 'roles');
      eq(docker(['ps', '-aq', '--filter', `label=multibase.project=${p.ref}`]).out, '', 'containers');
      const routes = inCp(`const http=require('http');http.get({socketPath:'/run/caddy-admin/admin.sock',path:'/config/apps/http/servers/srv0/routes',headers:{host:'localhost'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>console.log(b.includes('proj-${p.ref}')?'PRESENT':'ABSENT'))})`);
      eq(routes, 'ABSENT', 'caddy route');
      const tenant = inCp(`fetch('http://storage:5001/tenants/${p.ref}',{headers:{apikey:process.env.STORAGE_ADMIN_KEY}}).then(r=>console.log(r.status))`);
      eq(tenant, '404', 'storage tenant');
      if (REALTIME) {
        const rt = inCp(`const c=require('crypto');const b=(x)=>Buffer.from(x).toString('base64url');const h=b('{"alg":"HS256","typ":"JWT"}'),p=b(JSON.stringify({iss:'e2e',exp:Math.floor(Date.now()/1000)+60}));const t=h+'.'+p+'.'+c.createHmac('sha256',process.env.REALTIME_API_JWT_SECRET).update(h+'.'+p).digest('base64url');fetch('http://realtime:4000/api/tenants/${p.ref}',{headers:{authorization:'Bearer '+t}}).then(r=>console.log(r.status))`);
        eq(rt, '404', 'realtime tenant');
        eq(psql('postgres', `select count(*) from pg_replication_slots where database='app_${p.ref}'`), '0', 'replication slot');
      }
      eq(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -path '*${p.ref}*' | wc -l`]).out, '0', 'storage files');
      eq((await http(url(p, '/rest/v1/'))).status, 404, 'deleted project host');
    });
  }
} finally {
  for (const ref of created) {
    try { if (statusOf(ref) !== 'GONE') api('DELETE', `/api/projects/${ref}`); } catch { /* best-effort cleanup */ }
  }
}

console.log('\nRESULT  CHECK');
for (const r of results) console.log(`${r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'}    ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
