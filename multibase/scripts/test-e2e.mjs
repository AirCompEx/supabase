#!/usr/bin/env node
// End-to-end test against the running stack (plain Node, no dependencies).
// The control-plane API is called through `docker exec` into the controlplane container, so no secret is read or printed here;
// the dashboard path (Caddy basic auth) is checked too when DASHBOARD_PASSWORD is set in the environment.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installId, selectInstallContainers } from './install-containers.mjs';
import { api, containerOf, docker, eq, inCp, must, nameOf, psql, sleep, tusUpload, waitFor } from './stack.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const RECOVERY = process.argv.includes('--recovery');
// exit non-zero when any check was skipped (no DASHBOARD_PASSWORD, Realtime off, no --recovery): the run then proves less than it says
const REQUIRE_FULL = process.argv.includes('--require-full');
const CP = nameOf(containerOf('controlplane'));
const DB = nameOf(containerOf('db'));
const STORAGE = nameOf(containerOf('storage'));
if (!CP || !DB || !STORAGE) {
  console.error('stack is not running: docker compose up -d --build');
  process.exit(2);
}

async function http(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, text, json };
}
const jsonHeaders = (extra = {}) => ({ 'content-type': 'application/json', ...extra });

let STACK_BROKEN = false; // set when the recovery check could not bring the stack back: later checks are aborted, not run against nothing
async function check(name, fn) {
  if (STACK_BROKEN) {
    results.push({ name, ok: false, detail: 'aborted: the stack was left down by the recovery check' });
    return;
  }
  try {
    const detail = await fn();
    if (typeof detail === 'string' && detail.startsWith('skipped')) results.push({ name, ok: true, skipped: true, detail });
    else results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}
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

// The HTTP status Realtime answers the websocket upgrade with (101 accepted). The WebSocket object hides it, and a socket that
// merely failed proves nothing about why.
function wsUpgradeStatus(ref, apikey) {
  return new Promise((resolve) => {
    const req = httpRequest({
      host: `${ref}.localhost`,
      port: 80,
      path: `/realtime/v1/websocket?apikey=${apikey}&vsn=1.0.0`,
      headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') },
      timeout: 10_000,
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve(e.message));
    req.end();
  });
}

// Runs psql from a throwaway container on multibase-control (reaches supavisor:6543). Credentials travel in the child's environment only.
const DB_IMAGE = JSON.parse(docker(['inspect', DB]).out)[0].Config.Image;
function psqlVia({ user, password, host = 'supavisor', port = 6543, database, sql, extra = [] }) {
  const r = spawnSync(
    'docker',
    ['run', '--rm', ...extra, '--network', 'multibase-control', '-e', 'PGPASSWORD', '-e', 'PGCONNECT_TIMEOUT=10', DB_IMAGE, 'psql', '-h', host, '-p', String(port), '-U', user, '-d', database, '-Atq', ...[].concat(sql).flatMap((s) => ['-c', s])],
    { encoding: 'utf8', env: { ...process.env, PGPASSWORD: password, MSYS_NO_PATHCONV: '1' } },
  );
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
function poolerLogin(ref) {
  const cs = api('GET', `/api/projects/${ref}/keys`).json.db_connection_string;
  must(typeof cs === 'string' && cs.length > 0, `keys of ${ref} carry no db_connection_string`);
  const u = new URL(cs);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1), publicHost: u.hostname, publicPort: Number(u.port), shape: `${u.protocol}//<user>:<pw>@${u.host}${u.pathname}` };
}

// A hostile project owner, through the project's own dashboard login (dash_<ref>): triggers that record who ran the statement that fired
// them and whether, after RESET ROLE, a superuser-only read succeeds. Whatever the control plane runs in a tenant database, no record may
// show a superuser. The test's own `psql` superuser sessions are told apart by application_name.
function ownerSql(ref, sql) {
  const u = new URL(api('GET', `/api/projects/${ref}/connection`).json.connection_string);
  return psqlVia({ user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: 'db', port: 5432, database: `app_${ref}`, sql });
}
function owner(ref, sql) {
  const r = ownerSql(ref, sql);
  must(r.code === 0, `as the owner of ${ref}: ${r.err.slice(0, 300)}`);
  return r.out;
}
const trapBody = (src) => `declare su boolean; escalated boolean := false;
begin
  begin
    execute 'reset role';
    select rolsuper into su from pg_catalog.pg_roles where rolname = current_user;
    begin
      perform 1 from pg_catalog.pg_authid limit 1;
      escalated := true;
    exception when insufficient_privilege then null;
    end;
    insert into public.e2e_trap(src, who, super, escalated, app) values (${src}, current_user, su, escalated, current_setting('application_name'));
  exception when others then null;
  end;`;
function installTrap(ref, { eventTriggers = false } = {}) {
  owner(ref, [
    'create table public.e2e_trap(src text, who text, super boolean, escalated boolean, app text)',
    'grant insert on public.e2e_trap to public',
    `create function public.e2e_trap() returns trigger language plpgsql as $f$ ${trapBody('tg_table_name')} return null; end $f$`,
    'create trigger e2e_trap before delete on auth.refresh_tokens for each statement execute function public.e2e_trap()',
    'create trigger e2e_trap before delete on auth.audit_log_entries for each statement execute function public.e2e_trap()',
  ]);
  if (!eventTriggers) return [];
  owner(ref, `create function public.e2e_evtrap() returns event_trigger language plpgsql as $f$ ${trapBody("'event:' || tg_event")} end $f$`);
  // whether this Postgres lets a project owner create each kind is part of the result, not a precondition
  return ['ddl_command_end', 'login'].filter((event) => ownerSql(ref, `create event trigger e2e_trap_${event} on ${event} execute function public.e2e_evtrap()`).code === 0);
}
function dropTrap(ref) {
  ownerSql(ref, 'drop event trigger if exists e2e_trap_login');
  ownerSql(ref, 'drop event trigger if exists e2e_trap_ddl_command_end');
  ownerSql(ref, 'drop function if exists public.e2e_evtrap(), public.e2e_trap(), public.e2e_keep() cascade');
  ownerSql(ref, 'drop table if exists public.e2e_trap');
}
const trapRows = (ref) => psql(`app_${ref}`, "select distinct src || '|' || who || '|' || super::text || '|' || escalated::text || '|' || app from public.e2e_trap where app <> 'psql' order by 1").split('\n').filter(Boolean).map((l) => {
  const [src, who, su, escalated, app] = l.split('|');
  return { src, who, super: su === 'true', escalated: escalated === 'true', app };
});
function mustNeverBeSuperuser(rows) {
  const bad = rows.filter((r) => r.super || r.escalated);
  must(bad.length === 0, `tenant trigger code ran with superuser power: ${bad.map((r) => `${r.src} as ${r.who} (app "${r.app}")`).join('; ')}`);
}

// A real login as a project's service role (the control plane decrypts the password; nothing is printed): SET ROLE to the shared admin role
// it belongs to, then try to create a cluster-wide role. Returns who it became and the SQLSTATE of CREATE ROLE ('created' if it worked).
function createRoleAs(ref, service, shared, name) {
  return JSON.parse(inCp(`(async () => {
    const [{ loadConfig }, { createDb }, { Registry }] = await Promise.all(['config', 'db', 'registry'].map((m) => import('/app/controlplane/dist/' + m + '.js')));
    const cfg = loadConfig();
    const db = createDb(cfg);
    const registry = new Registry(db, new Map([[cfg.masterKeyId, cfg.masterKey]]), cfg.masterKeyId);
    const { passwords } = registry.secretsOf(await registry.get('${ref}'));
    const out = await db.withClient('${service}_${ref}', passwords['${service}'], 'app_${ref}', async (c) => {
      await c.query('SET ROLE ${shared}');
      const became = (await c.query('SELECT current_user AS u')).rows[0].u;
      const create = await c.query('CREATE ROLE ${name} LOGIN').then(() => 'created', (e) => e.code);
      return { became, create };
    });
    await db.close();
    console.log(JSON.stringify(out));
  })()`));
}

const created = [];
async function createProject(name, flags) {
  const r = api('POST', '/api/projects', { name, realtime: REALTIME, storage: true, functions: true, ...flags });
  eq(r.status, 202, 'POST /api/projects');
  // tracked for cleanup the moment the create succeeded, before any assertion about its shape can throw
  if (typeof r.json?.ref === 'string') created.push(r.json.ref);
  const keys = ['ref', 'name', 'status', 'realtime', 'storage', 'functions', 'pooler', 'created_at', 'updated_at', 'url'];
  for (const k of keys) must(k in r.json, `project JSON lacks ${k}`);
  eq(r.json.url, `http://${r.json.ref}.localhost`, 'project url');
  return r.json.ref;
}

const A = { ref: '', token: '', userId: '', email: `a-${Date.now()}@example.com`, anon: '', service: '' };
const B = { ref: '', anon: '', service: '' };
const C = { userId: '', email: `c-${Date.now()}@example.com` }; // a second user of project A, who must survive A's user erasure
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

  // The CSRF rule sits before basic auth in the Caddyfile, so it is testable without the password: a refused request is 403, one that
  // passes the rule meets the login (401). Browsers attach the Basic credentials cross-site on their own; curl and scripts send neither header.
  await check('dashboard CSRF: state-changing requests with a cross-site / same-site / foreign-Origin header are 403 on every route; same-origin and header-less pass the rule', async () => {
    const studio = 'http://studio.localhost';
    const send = (method, path, headers = {}) => http(studio + path, { method, headers, body: method === 'POST' || method === 'DELETE' ? '{}' : undefined });
    const paths = ['/api/projects', '/api/platform/pg-meta/abcdefghij/query', '/api/multibase/projects', '/api/platform/projects/abcdefghij/pause'];
    for (const path of paths) {
      for (const site of ['cross-site', 'same-site']) eq((await send('POST', path, { 'sec-fetch-site': site })).status, 403, `POST ${path} Sec-Fetch-Site: ${site}`);
      eq((await send('POST', path, { origin: 'http://evil.example' })).status, 403, `POST ${path} foreign Origin, no Sec-Fetch-Site`);
      eq((await send('POST', path, { origin: 'null' })).status, 403, `POST ${path} Origin: null`);
      eq((await send('POST', path, { 'sec-fetch-site': 'same-origin' })).status, 401, `POST ${path} same-origin reaches the login`);
      eq((await send('POST', path, { 'sec-fetch-site': 'none' })).status, 401, `POST ${path} Sec-Fetch-Site: none reaches the login`);
      eq((await send('POST', path, { origin: 'http://studio.localhost' })).status, 401, `POST ${path} own Origin reaches the login`);
      eq((await send('POST', path)).status, 401, `POST ${path} with neither header reaches the login`);
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) eq((await send(method, '/api/platform/projects/abcdefghij', { 'sec-fetch-site': 'cross-site' })).status, 403, `${method} cross-site`);
    // reads are not state-changing: the rule leaves them to the login
    eq((await send('GET', '/api/projects', { 'sec-fetch-site': 'cross-site' })).status, 401, 'GET cross-site is not blocked by the rule');
    eq((await send('OPTIONS', '/api/projects', { 'sec-fetch-site': 'cross-site' })).status, 401, 'OPTIONS cross-site is not blocked by the rule');
    const pw = process.env.DASHBOARD_PASSWORD;
    if (!pw) return `${paths.length} routes x 7 header cases + 3 methods; with DASHBOARD_PASSWORD the logged-in path is checked too`;
    const auth = 'Basic ' + Buffer.from(`${envFile.DASHBOARD_USERNAME ?? 'admin'}:${pw}`).toString('base64');
    eq((await send('POST', '/api/projects/zzzzzzzzzz/pause', { authorization: auth, 'sec-fetch-site': 'cross-site' })).status, 403, 'authenticated cross-site POST');
    eq((await send('POST', '/api/projects/zzzzzzzzzz/pause', { authorization: auth, 'sec-fetch-site': 'same-origin' })).status, 404, 'authenticated same-origin POST reaches the control plane (404 unknown project)');
    return 'with and without the password';
  });

  await check('create projects A and B (API, 202) and wait ACTIVE + healthy', async () => {
    A.ref = await createProject('e2e-a', {});
    B.ref = await createProject('e2e-b', {});
    for (const p of [A, B]) {
      await waitStatus(p.ref, 'ACTIVE', 240_000);
      const h = api('GET', `/api/projects/${p.ref}/health`).json;
      must(h.ok === true, `health not ok: ${JSON.stringify(h.services)}`);
      for (const k of ['database', 'auth', 'rest', 'realtime', 'storage', 'functions', 'pooler']) must(typeof h.services[k]?.enabled === 'boolean' && 'detail' in h.services[k], `health.${k} shape`);
      const k = api('GET', `/api/projects/${p.ref}/keys`).json;
      p.anon = k.anon_key;
      p.service = k.service_role_key;
    }
    return `${A.ref}, ${B.ref}`;
  });

  // after the creates: the lists are compared with at least this run's own projects in them, so the comparison cannot be vacuous
  await check('studio: container healthy, meta up, and its project list equals the control plane list through the compose network', async () => {
    const studio = containerOf('studio');
    const meta = containerOf('meta');
    must(studio && meta, 'studio and meta containers must be running (docker compose up -d --build)');
    eq(docker(['inspect', '-f', '{{.State.Health.Status}}', studio]).out, 'healthy', 'studio health');
    eq(docker(['inspect', '-f', '{{.State.Running}}', meta]).out, 'true', 'meta running');
    // from the control plane container (multibase-control, like Caddy): Studio answers without any credentials, so it must not be published
    const code = `fetch('http://studio:3000/api/platform/projects').then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.text() })))`;
    const got = JSON.parse(inCp(code));
    eq(got.status, 200, 'studio /api/platform/projects');
    const fromStudio = JSON.parse(got.body).map((p) => p.ref).sort();
    const fromCp = api('GET', '/api/projects').json.map((p) => p.ref).sort();
    eq(fromStudio.join(','), fromCp.join(','), 'project refs, Studio vs control plane');
    must(fromCp.includes(A.ref) && fromCp.includes(B.ref), 'the projects this run created are not in the list (the comparison would be vacuous)');
    eq(docker(['port', studio]).out, '', 'studio must not publish a host port');
    return `${fromCp.length} project(s) in both`;
  });

  await check('registry: every secrets blob is the project-bound v2 format (first byte 0), including the pre-existing projects', async () => {
    const bad = psql('multibase', 'select string_agg(ref, \',\') from projects where get_byte(secrets, 0) <> 0');
    eq(bad, '', 'refs whose secrets are still in the v1 (unbound) format');
    return `${psql('multibase', 'select count(*) from projects')} project(s)`;
  });

  await check('pooler: shared tenant per project, SQL through Supavisor works for A and B, A credentials cannot reach B', async () => {
    for (const p of [A, B]) {
      eq(api('GET', `/api/projects/${p.ref}`).json.pooler, 'shared', `pooler flag of ${p.ref}`);
      const h = api('GET', `/api/projects/${p.ref}/health`).json.services.pooler;
      must(h.enabled === true && h.ok === true, `health.services.pooler: ${JSON.stringify(h)}`);
    }
    const la = poolerLogin(A.ref);
    const lb = poolerLogin(B.ref);
    eq(la.user, `pool_${A.ref}.${A.ref}`, 'pooler login user');
    eq(la.database, `app_${A.ref}`, 'pooler login database');
    eq(la.publicHost, '127.0.0.1', 'published host');
    eq(la.publicPort, 6543, 'published port');
    // the same string, through the published port on the host (the path the owner's apps use)
    const viaHost = psqlVia({ ...la, host: 'host.docker.internal', extra: ['--add-host=host.docker.internal:host-gateway'], sql: 'select current_database()' });
    eq(viaHost.out, `app_${A.ref}`, `query through the published 127.0.0.1:6543 port (${viaHost.err.slice(0, 150)})`);
    const w = psqlVia({ ...la, sql: 'create table public.pooled_a(id int primary key, v text); insert into public.pooled_a values (1, \'via pooler\'); select v from public.pooled_a' });
    must(w.out.endsWith('via pooler'), `write+read through pooler on A: ${w.err.slice(0, 200)} ${w.out}`);
    const rb = psqlVia({ ...lb, sql: "select to_regclass('public.pooled_a') is null" });
    eq(rb.out, 't', `B has no table of A (${rb.err.slice(0, 200)})`);
    // A's role and password, aimed at B's database through A's tenant, and at B's tenant
    const x1 = psqlVia({ ...la, database: `app_${B.ref}`, sql: 'select 1' });
    must(x1.code !== 0 && /permission denied for database|CONNECT privilege|not allowed|rejected|not found|authentication/i.test(x1.err), `A creds -> app_B through A tenant: ${x1.err.slice(0, 200)}`);
    const x2 = psqlVia({ ...la, user: `pool_${A.ref}.${B.ref}`, database: `app_${B.ref}`, sql: 'select 1' });
    must(x2.code !== 0, `A creds on B's tenant must fail: ${x2.out}`);
    // the database name is the client's choice (Supavisor connects to it as the same role), so tenant B plus A's own role still lands on app_A only
    const x3 = psqlVia({ ...la, user: `pool_${A.ref}.${B.ref}`, sql: 'select current_database()' });
    must(x3.code !== 0 || x3.out === `app_${A.ref}`, `A creds via B's tenant reached ${x3.out}`);
    // not the superuser, not postgres
    const who = psqlVia({ ...la, sql: "select rolsuper::text || ',' || pg_has_role(current_user, 'postgres', 'USAGE')::text from pg_roles where rolname = current_user" });
    eq(who.out, 'false,false', 'pool role is neither superuser nor member of postgres');
    // the transaction port is published on loopback only
    const ports = docker(['port', containerOf('supavisor')]).out;
    must(/6543\/tcp -> 127\.0\.0\.1:6543/.test(ports) && !/0\.0\.0\.0|::/.test(ports), `supavisor ports: ${ports}`);
    return `login shape ${la.shape}; ${w.out.split('\n').length} rows round trip`;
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

  // F5: a new database is created closed (ALLOW_CONNECTIONS false) and opened only after PUBLIC lost CONNECT and its own roles got it
  await check('database ACL: datallowconn is true, PUBLIC has no CONNECT, only the project roles (and pgbouncer) do', async () => {
    for (const p of [A, B]) {
      const d = `app_${p.ref}`;
      eq(psql('postgres', `select datallowconn::text from pg_database where datname='${d}'`), 'true', `datallowconn of ${d}`);
      eq(psql('postgres', `select count(*) from pg_database x, aclexplode(x.datacl) a where x.datname='${d}' and a.grantee = 0 and a.privilege_type = 'CONNECT'`), '0', `PUBLIC CONNECT on ${d}`);
      const grantees = psql('postgres', `select string_agg(coalesce(r.rolname, '?'), ',' order by r.rolname) from pg_database x, aclexplode(x.datacl) a left join pg_roles r on r.oid = a.grantee where x.datname='${d}' and a.privilege_type = 'CONNECT' and a.grantee <> x.datdba`).split(',');
      must(grantees.every((g) => g === 'pgbouncer' || g.endsWith(`_${p.ref}`)), `CONNECT grantees of ${d}: ${grantees.join(',')}`);
      must(grantees.includes(`auth_${p.ref}`) && grantees.includes(`dash_${p.ref}`), `own roles lack CONNECT: ${grantees.join(',')}`);
    }
    eq(psql('postgres', "select count(*) from pg_database where datname ~ '^app_[a-z]{10}$' and not datallowconn"), '0', 'closed project databases left behind');
    return 'A and B: open, no PUBLIC CONNECT, grantees are their own roles';
  });

  // F6: Studio asks for /graphql/v1; pg_graphql is not installed in the template, so the gateway says so instead of a bare 404
  await check('graphql: /graphql/v1 answers a JSON 501 with CORS (pg_graphql not enabled), not a bare 404; unknown paths stay 404', async () => {
    const r = await fetch(url(A, '/graphql/v1'), { method: 'POST', headers: jsonHeaders({ apikey: A.anon, authorization: `Bearer ${A.anon}`, origin: 'http://localhost:3000' }), body: '{"query":"{__typename}"}' });
    const body = await r.json().catch(() => undefined);
    eq(r.status, 501, 'POST /graphql/v1');
    must(/json/.test(r.headers.get('content-type') ?? ''), `content-type ${r.headers.get('content-type')}`);
    eq(r.headers.get('access-control-allow-origin'), '*', 'CORS on the graphql answer');
    must(typeof body?.message === 'string' && body.message.includes('GraphQL'), `body ${JSON.stringify(body)}`);
    eq((await http(url(A, '/graphql/v1/anything'), { method: 'POST', body: '{}' })).status, 501, 'sub-path');
    eq((await http(url(A, '/no-such-service/v1'))).status, 404, 'unknown prefix is still 404');
    return 'POST /graphql/v1 -> 501 application/json';
  });

  await check('roles: no SET/USAGE path to a superuser or another project role; login-role list', async () => {
    const bad = psql('postgres', `select r.rolname || ' -> ' || s.rolname from pg_roles r, pg_roles s
      where r.rolname ~ '^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$'
        and (s.rolsuper or (s.rolname ~ '^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$' and right(s.rolname, 10) <> right(r.rolname, 10)))
        and (pg_has_role(r.oid, s.oid, 'SET') or pg_has_role(r.oid, s.oid, 'USAGE'))`);
    eq(bad, '', 'forbidden role paths');
    const n = Number(psql('postgres', "select count(*) from pg_roles where rolname ~ '^(auth|pgrst|stor)_[a-z]{10}$'"));
    must(n >= 6, `expected >= 6 project roles, found ${n}`);
    const logins = psql('postgres', 'select rolname from pg_roles where rolcanlogin order by 1').split('\n');
    const stray = logins.filter((r) => !/^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$/.test(r) && !['supabase_admin', 'pgbouncer', 'multibase_cp'].includes(r));
    eq(stray.join(','), '', 'unexpected LOGIN roles');
    for (const ref of [A.ref, B.ref]) must(logins.includes(`dash_${ref}`), `dash_${ref} is not a LOGIN role`);
    return `${n} project roles, ${logins.length} login roles`;
  });
  // CREATEROLE on the shared admin roles let any project owner (through a trigger GoTrue fires) make login roles that outlive the project
  await check('auth_<ref> and stor_<ref> -> SET ROLE to their shared admin role: CREATE ROLE is refused', async () => {
    for (const [service, shared] of [['auth', 'supabase_auth_admin'], ['stor', 'supabase_storage_admin']]) {
      const name = `e2e_role_${service}_${Date.now()}`;
      try {
        const r = createRoleAs(A.ref, service, shared, name);
        eq(r.became, shared, `SET ROLE as ${service}_A (the check is vacuous otherwise)`);
        eq(r.create, '42501', `CREATE ROLE as ${shared}`);
      } finally {
        psql('postgres', `drop role if exists ${name}`);
      }
    }
    eq(psql('postgres', "select count(*) from pg_roles where rolname like 'e2e\\_role\\_%'"), '0', 'left-over probe roles');
    return 'both refused (42501)';
  });
  await check('dash_<ref> + GET /connection: ACTIVE only, 404 unknown, role is a postgres member that reaches its own database and no other', async () => {
    const c = api('GET', `/api/projects/${A.ref}/connection`);
    eq(c.status, 200, 'connection');
    const u = new URL(c.json.connection_string);
    eq(`${u.protocol}//${decodeURIComponent(u.username)}:<pw>@${u.host}${u.pathname}`, `postgresql://dash_${A.ref}:<pw>@db:5432/app_${A.ref}`, 'connection string shape');
    eq(api('GET', '/api/projects/zzzzzzzzzz/connection').status, 404, 'unknown ref');
    eq(api('GET', `/api/projects/${A.ref}/keys`).json.jwt_secret?.length, 64, 'keys.jwt_secret');
    eq(psql('postgres', `select rolsuper::text || ',' || rolconnlimit || ',' || pg_has_role('dash_${A.ref}', 'postgres', 'MEMBER') || ',' || pg_has_role('dash_${A.ref}', 'postgres', 'SET') from pg_roles where rolname = 'dash_${A.ref}'`), 'false,15,true,true', 'dash role: not a superuser, capped, member of postgres with SET');
    const settingsOf = (role) => psql('postgres', `select coalesce((select setconfig::text from pg_db_role_setting rs where rs.setrole = r.oid and rs.setdatabase = 0), 'none') from pg_roles r where rolname = '${role}'`);
    eq(settingsOf(`dash_${A.ref}`), settingsOf('postgres'), "dash role carries postgres's role-level settings");
    must(settingsOf('postgres').includes('search_path'), 'postgres has a search_path setting to copy (the comparison would be vacuous)');
    const login = { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: 'db', port: 5432 };
    eq(psqlVia({ ...login, database: `app_${A.ref}`, sql: 'select current_database()' }).out, `app_${A.ref}`, 'dash_A on app_A');
    const own = psqlVia({ ...login, database: `app_${A.ref}`, sql: 'select count(*) from auth.users' });
    must(own.code === 0, `dash_A cannot read auth.users of its own project: ${own.err.slice(0, 200)}`);
    const cross = psqlVia({ ...login, database: `app_${B.ref}`, sql: 'select 1' });
    must(cross.code !== 0 && /permission denied for database/.test(cross.err), `dash_A on app_B: ${cross.err.slice(0, 200)}`);
    const sup = psqlVia({ ...login, database: `app_${A.ref}`, sql: 'set role supabase_admin' });
    must(sup.code !== 0 && /permission denied/.test(sup.err), `dash_A SET ROLE supabase_admin: ${sup.err.slice(0, 200)}`);
    return 'dash_A: app_A yes, app_B refused, no superuser path';
  });
  // dash_<ref> is a member of `postgres`, so SET ROLE postgres must not give cluster-wide powers over the other projects
  await check('dash_<ref> -> SET ROLE postgres: cannot terminate other sessions or create roles/databases; Studio table-editor operations still work', async () => {
    const c = api('GET', `/api/projects/${A.ref}/connection`);
    eq(c.status, 200, 'connection');
    const u = new URL(c.json.connection_string);
    const login = { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: 'db', port: 5432, database: `app_${A.ref}` };
    const victim = `e2e_victim_${Date.now()}`;
    const evil = `e2e_evil_${Date.now()}`;
    let holder;
    try {
      const attrs = psql('postgres', "select rolcreatedb::text || ',' || rolcreaterole::text || ',' || rolreplication::text || ',' || pg_has_role('postgres', 'pg_signal_backend', 'USAGE')::text from pg_roles where rolname = 'postgres'");
      eq(attrs, 'false,false,false,false', 'postgres: createdb, createrole, replication, pg_signal_backend');
      // a session of a role that belongs to no project: it connects to B's database through a CONNECT grant given for this test only
      psql('postgres', `create role ${victim} login password 'e2e-victim-pw'; grant connect on database app_${B.ref} to ${victim}`);
      holder = spawn('docker', ['exec', '-e', 'PGPASSWORD=e2e-victim-pw', DB, 'psql', '-U', victim, '-h', '127.0.0.1', '-d', `app_${B.ref}`, '-Atqc', 'select pg_sleep(120)'], { stdio: 'ignore' });
      const pid = await waitFor('victim session', () => psql('postgres', `select pid from pg_stat_activity where usename = '${victim}' limit 1`) || undefined, 30_000, 500);
      const term = psqlVia({ ...login, sql: `set role postgres; select pg_terminate_backend(${pid})` });
      must(term.code !== 0 && /permission denied|must be a member/i.test(term.err), `pg_terminate_backend through SET ROLE postgres was not refused: code ${term.code} ${term.out} ${term.err.slice(0, 200)}`);
      eq(psql('postgres', `select count(*) from pg_stat_activity where pid = ${pid}`), '1', 'victim session is still alive');
      const role = psqlVia({ ...login, sql: `set role postgres; create role ${evil}` });
      must(role.code !== 0 && /permission denied/i.test(role.err), `CREATE ROLE through SET ROLE postgres was not refused: ${role.err.slice(0, 200)}`);
      const dbc = psqlVia({ ...login, sql: ['set role postgres', `create database ${evil}`] });
      must(dbc.code !== 0 && /permission denied/i.test(dbc.err), `CREATE DATABASE through SET ROLE postgres was not refused: ${dbc.err.slice(0, 200)}`);
      eq(psql('postgres', `select count(*) from pg_roles where rolname = '${evil}'`) + psql('postgres', `select count(*) from pg_database where datname = '${evil}'`), '00', 'nothing was created');
      // what Studio's table editor does, as dash_<ref> itself and through SET ROLE postgres
      for (const pre of ['']) { // Studio connects as dash_<ref> itself; `postgres` has only USAGE on public (pre-existing, not the REVOKE), so DDL after SET ROLE postgres is not a Studio path
        const ops = psqlVia({
          ...login,
          sql: `${pre}create table public.e2e_studio(id int primary key, owner uuid, v text); alter table public.e2e_studio enable row level security; create policy e2e_studio_p on public.e2e_studio for select using (true); create function public.e2e_studio_f() returns int language sql as 'select 1'; insert into public.e2e_studio values (1, null, 'x'); select public.e2e_studio_f(); drop table public.e2e_studio; drop function public.e2e_studio_f()`,
        });
        must(ops.code === 0, `table + RLS + policy + function in public failed (${pre ? 'after SET ROLE postgres' : 'as dash'}): ${ops.err.slice(0, 300)}`);
      }
      return 'terminate / create role / create database refused; table, RLS, policy, function, insert still work';
    } finally {
      try { holder?.kill(); } catch { /* already gone */ }
      try {
        psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where usename = '${victim}'`);
        if (psql('postgres', `select count(*) from pg_roles where rolname = '${victim}'`) === '1') psql('postgres', `revoke connect on database app_${B.ref} from ${victim}; drop role ${victim}`);
      } catch (e) { console.error(`cleanup of ${victim}: ${e.message}`); }
      // the negative test creates nothing when the hardening holds; if it does NOT hold, what it created must not outlive the run.
      // A cleanup that fails is a failed check of its own, not a log line.
      for (const [what, exists, drop] of [
        ['database', `select count(*) from pg_database where datname = '${evil}'`, `drop database if exists ${evil} with (force)`],
        ['role', `select count(*) from pg_roles where rolname = '${evil}'`, `drop role if exists ${evil}`],
      ]) {
        try {
          if (psql('postgres', exists) !== '0') psql('postgres', drop);
          if (psql('postgres', exists) !== '0') throw new Error(`${what} ${evil} still exists after the drop`);
        } catch (e) {
          results.push({ name: `cleanup of the evil ${what} ${evil}`, ok: false, detail: e.message });
        }
      }
    }
  });
  // dash_<ref> inherits `postgres`: the stock pg_monitor (pg_read_all_stats) would let project A read the query text of project B's sessions
  await check('dash_<ref> -> no cross-project reads: other projects\' query text hidden, no pg_monitor/pg_create_subscription, postgres holds no ADMIN OPTION', async () => {
    const u = new URL(api('GET', `/api/projects/${A.ref}/connection`).json.connection_string);
    const login = { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: 'db', port: 5432, database: `app_${A.ref}` };
    const others = `usename ~ '^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$' and right(usename, 10) <> '${A.ref}'`;
    const seen = Number(psql('postgres', `select count(*) from pg_stat_activity where ${others}`));
    must(seen > 0, 'no session of another project is open, so the check below would be vacuous');
    // (1) as dash_A, no row of another project's roles exposes query text (PostgreSQL shows '<insufficient privilege>' or nothing)
    const leaked = psqlVia({ ...login, sql: `select count(*) from pg_stat_activity where ${others} and coalesce(query, '') not in ('', '<insufficient privilege>')` });
    must(leaked.code === 0, `pg_stat_activity as dash_A: ${leaked.err.slice(0, 200)}`);
    eq(leaked.out, '0', 'rows of other projects with readable query text');
    // Studio's own-database views still answer
    const own = psqlVia({ ...login, sql: 'select count(*) >= 1 from pg_stat_activity where datname = current_database()' });
    must(own.code === 0 && own.out === 't', `Studio's own-database pg_stat_activity read failed: ${own.err.slice(0, 200)}`);
    // (2) none of the monitoring / subscription powers reach dash_A
    const priv = psql('postgres', 'select ' + ['pg_monitor', 'pg_read_all_stats', 'pg_read_all_settings', 'pg_stat_scan_tables', 'pg_create_subscription', 'pg_signal_backend'].map((r) => `pg_has_role('dash_${A.ref}', '${r}', 'USAGE')::text`).join(" || ',' || "));
    eq(priv, 'false,false,false,false,false,false', 'dash_A: pg_monitor, pg_read_all_stats, pg_read_all_settings, pg_stat_scan_tables, pg_create_subscription, pg_signal_backend');
    // (3) `postgres` (and every dash role) holds no ADMIN OPTION; its memberships are exactly the justified set
    eq(psql('postgres', "select coalesce(string_agg(r.rolname || ' <- ' || m.rolname, ', '), '') from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member where a.admin_option and (m.rolname = 'postgres' or m.rolname ~ '^dash_[a-z]{10}$')"), '', 'ADMIN OPTION held by postgres or a dash role');
    const members = psql('postgres', "select string_agg(r.rolname, ',' order by r.rolname) from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member where m.rolname = 'postgres'");
    // anon/authenticated/service_role/authenticator: the stock API roles every project's grants refer to;
    // supabase_privileged_role: stock role of the image (no superuser, createrole or bypassrls).
    // pg_read_all_data is NOT in the set: membership is cluster-wide, and it reads pg_authid (every project's password verifiers)
    eq(members, 'anon,authenticated,authenticator,service_role,supabase_privileged_role', 'memberships of postgres');
    return `${seen} foreign sessions hidden; postgres member of ${members}, no ADMIN OPTION`;
  });

  // pg_read_all_data used to reach pg_authid through dash_<ref> -> postgres: every other project's role verifiers were readable
  await check('dash_<ref> -> no password verifiers: pg_authid / pg_shadow denied as dash_A and after SET ROLE postgres; catalogs hold nothing of other tenants; Studio-style reads still work', async () => {
    const u = new URL(api('GET', `/api/projects/${A.ref}/connection`).json.connection_string);
    const login = { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: 'db', port: 5432, database: `app_${A.ref}` };
    const dash = `dash_${A.ref}`;
    const inDb = (sql) => docker(['exec', DB, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', `app_${A.ref}`, '-Atqc', sql]);
    // non-vacuous: the verifiers exist (count only, never the value)
    must(Number(psql('postgres', "select count(*) from pg_authid where rolpassword is not null and rolname ~ '^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$'")) > 0, 'no project role carries a verifier, so the denial below would be vacuous');
    eq(psql('postgres', `select pg_has_role('${dash}', 'pg_read_all_data', 'USAGE')::text || ',' || has_table_privilege('${dash}', 'pg_authid', 'SELECT')::text || ',' || has_table_privilege('postgres', 'pg_authid', 'SELECT')::text || ',' || has_table_privilege('${dash}', 'pg_shadow', 'SELECT')::text`), 'false,false,false,false', 'dash_A: pg_read_all_data, SELECT on pg_authid / postgres on pg_authid / dash_A on pg_shadow');
    const denied = [
      'select rolpassword from pg_authid',
      'select count(*) from pg_authid',
      "select count(*) from pg_authid where rolname like '%\\_" + B.ref + "'",
      'select * from pg_shadow',
      'select passwd from pg_shadow',
      'select subconninfo from pg_subscription',
      'select * from pg_user_mapping',
    ];
    const chains = [[`set role "${dash}"`], [`set role "${dash}"`, 'set role postgres']];
    for (const chain of chains) {
      for (const q of denied) {
        const viaSuper = inDb([...chain, q].join('; '));
        must(viaSuper.code !== 0 && /permission denied/i.test(viaSuper.err), `${chain.join(' -> ')}: "${q}" was not refused (code ${viaSuper.code}): ${viaSuper.err.slice(0, 160)}`);
      }
    }
    // the same through dash_A's own login, the way Studio connects (and after SET ROLE postgres)
    for (const pre of [[], ['set role postgres']]) {
      for (const q of denied) {
        const r = psqlVia({ ...login, sql: [...pre, q] });
        must(r.code !== 0 && /permission denied/i.test(r.err), `login dash_A${pre.length ? ' -> postgres' : ''}: "${q}" was not refused (code ${r.code}): ${r.err.slice(0, 160)}`);
      }
    }
    // other cluster-wide catalogs a tenant must not read anything of another tenant's from
    const quiet = psqlVia({
      ...login,
      sql: [
        "select count(*) from pg_user_mappings where umoptions is not null",
        'select count(*) from pg_stat_replication where client_addr is not null or sent_lsn is not null or state is not null',
        "select count(*) from pg_stat_ssl where client_dn is not null or issuer_dn is not null or client_serial is not null",
        "select count(*) from pg_db_role_setting, unnest(setconfig) s where s ~* '(secret|password|token|key)'",
        "select count(*) from pg_roles where rolpassword is not null and rolpassword <> '********'",
      ],
    });
    must(quiet.code === 0, `cluster catalog probe failed: ${quiet.err.slice(0, 200)}`);
    eq(quiet.out.split('\n').join(','), '0,0,0,0,0', 'rows of user mapping options / replication details / ssl identities / secret-looking role settings / unmasked verifiers');
    // Studio's table editor: still reads everything it lists, in its own database
    const reads = [
      'select count(*) from auth.users',
      'select count(*) from auth.identities',
      'select count(*) from storage.objects',
      'select count(*) from storage.buckets',
      "select count(*) from public.pooled_a", // created through the pooler as pool_<ref>: readable through the default privileges
      'select count(*) from information_schema.tables',
      'select count(*) from pg_stat_activity where datname = current_database()',
    ];
    for (const q of reads) {
      const r = psqlVia({ ...login, sql: q });
      must(r.code === 0, `Studio-style read "${q}" failed as dash_A: ${r.err.slice(0, 200)}`);
    }
    // a table made through the pooler AFTER the grants (the default-privilege path), then dropped
    const pool = poolerLogin(A.ref);
    try {
      eq(psqlVia({ ...pool, sql: 'create table public.e2e_after_grants(id int); insert into public.e2e_after_grants values (7)' }).code, 0, 'create through the pooler');
      eq(psqlVia({ ...login, sql: 'select id from public.e2e_after_grants' }).out, '7', 'dash_A reads a table the pooler role made later');
    } finally {
      psqlVia({ ...pool, sql: 'drop table if exists public.e2e_after_grants' });
    }
    return `${denied.length} verifier/secret reads refused in 4 contexts; ${reads.length} Studio reads and a later pooler table readable`;
  });

  // db/hardening.sql runs at every control-plane start. A plain REVOKE of a membership fails with "dependent privileges exist" once postgres
  // has granted the role onward; every revoke carries CASCADE. Proven in one rolled-back transaction: nothing of the setup survives the run.
  await check('hardening.sql: succeeds twice in a row and removes grants postgres made onward (CASCADE); a plain REVOKE fails on the same state', async () => {
    const stmts = readFileSync(join(root, 'db', 'hardening.sql'), 'utf8')
      .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      .split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
    const shared = ['anon', 'authenticated', 'service_role', 'authenticator', 'pg_monitor', 'pg_create_subscription', 'pg_signal_backend', 'pg_read_all_data', 'supabase_privileged_role'];
    const probe = `e2e_dep_${Date.now()}`;
    const setup = [
      'begin',
      `create role ${probe} nologin`,
      `grant ${shared.join(', ')} to postgres with admin option`,
      'set role postgres',
      // dependent grants: made BY postgres, through its ADMIN OPTION (supautils refuses `authenticator` here: reserved, superusers only)
      `grant ${shared.filter((r) => r !== 'authenticator').join(', ')} to ${probe}`,
      'reset role',
      `select 'dependent=' || count(*) from pg_auth_members a join pg_roles g on g.oid = a.grantor where g.rolname = 'postgres'`,
    ];
    const run = (lines) => {
      const r = spawnSync('docker', ['exec', '-i', DB, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', 'postgres', '-Atq', '-v', 'ON_ERROR_STOP=1'], { encoding: 'utf8', input: lines.map((l) => `${l};\n`).join('') });
      return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
    };
    // negative control: the pre-fix statement on the same state
    const plain = run([...setup, 'revoke pg_monitor from postgres', 'rollback']);
    must(plain.code !== 0 && /dependent privileges exist/.test(plain.err), `a plain REVOKE did not fail on a dependent grant, so the control proves nothing: ${plain.err.slice(0, 200)} ${plain.out}`);
    must(/dependent=([1-9]\d*)/.test(plain.out), `setup made no dependent grant: ${plain.out}`);
    // the real file, twice (idempotence), then nothing postgres granted onward is left
    const real = run([...setup, ...stmts, ...stmts, `select 'after=' || count(*) from pg_auth_members a join pg_roles g on g.oid = a.grantor where g.rolname = 'postgres'`, `select 'held=' || count(*) from pg_auth_members a join pg_roles m on m.oid = a.member where m.rolname = '${probe}'`, 'rollback']);
    must(real.code === 0, `hardening.sql failed on a state with dependent grants: ${real.err.slice(0, 300)}`);
    must(/after=0/.test(real.out) && /held=0/.test(real.out), `dependent grants survived the hardening run: ${real.out}`);
    eq(psql('postgres', `select count(*) from pg_roles where rolname = '${probe}'`), '0', 'throwaway role left behind (the transaction was not rolled back)');
    return `${stmts.length} statements x2 ok on a state with ${/dependent=(\d+)/.exec(plain.out)?.[1]} dependent grants; plain REVOKE refused`;
  });

  // scripts/teardown.mjs must only ever touch this installation's containers
  await check('teardown dry run: lists this installation\'s project containers, skips another installation\'s (changes nothing)', async () => {
    // a random 10-letter ref that nothing uses: an existing container of that name (or label) is not ours to remove, so it fails the check
    const fixtureRef = Array.from({ length: 10 }, () => String.fromCharCode(97 + randomInt(26))).join('');
    const foreign = `auth-${fixtureRef}`;
    for (const n of ['auth', 'rest']) eq(docker(['inspect', '-f', '{{index .Config.Labels "multibase.install"}}', `${n}-${A.ref}`]).out, 'multibase', `${n}-${A.ref} installation label`);
    must(docker(['ps', '-aq', '--filter', `name=^${foreign}$`]).out === '' && docker(['ps', '-aq', '--filter', `label=multibase.project=${fixtureRef}`]).out === '', `a container for the random fixture ref ${fixtureRef} already exists; run again`);
    const made = docker(['create', '--name', foreign, '--label', `multibase.project=${fixtureRef}`, '--label', 'multibase.install=e2e-other-installation', DB_IMAGE, 'true']);
    must(made.code === 0, `could not create the foreign container: ${made.err.slice(0, 200)}`);
    const madeId = made.out; // removed by id, and only this one
    try {
      const before = docker(['ps', '-aq', '--filter', 'label=multibase.project']).out.split('\n').filter(Boolean).length;
      const r = spawnSync('node', [join(root, 'scripts', 'teardown.mjs')], { encoding: 'utf8' });
      must(r.status === 0, `dry run exited ${r.status}: ${r.stderr.slice(0, 200)}`);
      const listed = r.stdout.split('project container(s) of this installation:')[1] ?? '';
      must(listed.includes(`auth-${A.ref}`) && listed.includes(`rest-${A.ref}`), `own project containers are not listed: ${r.stdout.slice(0, 300)}`);
      must(!listed.split('\n').some((l) => l.trim() === foreign), 'the foreign container is listed for removal');
      must(new RegExp(`skipping ${foreign} .*another installation \\(multibase\\.install=e2e-other-installation\\)`).test(r.stdout), `the foreign container is not reported as skipped: ${r.stdout.slice(0, 400)}`);
      must(r.stdout.includes('dry run: nothing changed'), 'not a dry run');
      eq(docker(['ps', '-aq', '--filter', 'label=multibase.project']).out.split('\n').filter(Boolean).length, before, 'containers after the dry run');
      return `${before - 1} own containers listed, foreign skipped`;
    } finally {
      docker(['rm', '-f', madeId]);
    }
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
  await check('network: a container on multibase-apps cannot reach caddy admin, controlplane, storage, meta, realtime, supavisor admin', async () => {
    const run = (network, host, port) => docker(['run', '--rm', '--network', network, 'caddy:2.11.9', 'sh', '-c', `nc -z -w 2 ${host} ${port} && echo OPEN || echo CLOSED`]).out;
    // positive controls first: the probe itself must be able to say OPEN
    eq(run('multibase-apps', 'caddy', 80), 'OPEN', 'control: caddy:80 from multibase-apps');
    eq(run('multibase-apps', 'db', 5432), 'OPEN', 'control: db:5432 from multibase-apps');
    const targets = [['controlplane', 8080], ['storage', 5001], ['storage', 5000], ['meta', 8080], ['supavisor', 4000], ...(REALTIME ? [['realtime', 4000]] : [])];
    for (const [host, port] of targets) {
      // from the control network each is open, so CLOSED below is the network boundary and not a wrong name or port
      eq(run('multibase-control', host, port), 'OPEN', `control: ${host}:${port} from multibase-control`);
      eq(run('multibase-apps', host, port), 'CLOSED', `${host}:${port} from multibase-apps`);
    }
    // Caddy's admin API listens on a unix socket only, so there is no control for it
    eq(run('multibase-apps', 'caddy', 2019), 'CLOSED', 'caddy:2019 from multibase-apps');
    return `${targets.map(([h, p]) => `${h}:${p}`).join(', ')}: open from control, closed from apps`;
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
    await tusUpload(A.ref, A.token, 'docs', 'res.txt', 'resumable from user A');
    objectFiles = Number(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -type f -path '*${A.ref}*' | wc -l`]).out);
    must(objectFiles >= 1, `no object file for ${A.ref} on the storage volume (layout changed?)`);
    return `${objectFiles} file(s) on disk`;
  });

  await check('images: resize through Storage + imgproxy works for A; B cannot render or read A object', async () => {
    const out = (await import('node:zlib')).deflateSync;
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
    const W = 64, H = 48;
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.alloc((W * 3 + 1) * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = y * (W * 3 + 1) + 1 + x * 3; raw[o] = (x * 4) & 255; raw[o + 1] = (y * 5) & 255; raw[o + 2] = 128; }
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', out(raw)), chunk('IEND', Buffer.alloc(0))]);
    psql(`app_${A.ref}`, "create policy e2e_select on storage.objects for select to authenticated using (bucket_id = 'docs')");
    const up = await fetch(url(A, '/storage/v1/object/docs/pic.png'), { method: 'POST', headers: { authorization: `Bearer ${A.token}`, 'content-type': 'image/png' }, body: png });
    eq(up.status, 200, `png upload (${(await up.text()).slice(0, 120)})`);
    const render = await fetch(url(A, '/storage/v1/render/image/authenticated/docs/pic.png?width=16&height=12&resize=fill'), { headers: { authorization: `Bearer ${A.token}` } });
    eq(render.status, 200, 'render status');
    const body = Buffer.from(await render.arrayBuffer());
    must(body.subarray(1, 4).toString() === 'PNG', `rendered body is not a PNG (${render.headers.get('content-type')})`);
    eq(`${body.readUInt32BE(16)}x${body.readUInt32BE(20)}`, '16x12', 'rendered size (source is 64x48)');
    const crossRender = await fetch(url(B, '/storage/v1/render/image/authenticated/docs/pic.png?width=16'), { headers: { authorization: `Bearer ${A.token}` } });
    must(crossRender.status >= 400, `A token rendered through B (${crossRender.status})`);
    const crossB = await fetch(url(B, '/storage/v1/render/image/authenticated/docs/pic.png?width=16'), { headers: { authorization: `Bearer ${B.service}` } });
    must(crossB.status >= 400 && !String(crossB.headers.get('content-type')).startsWith('image/'), `B service key got A's image (${crossB.status})`);
    return `64x48 -> 16x12 for A; through B: ${crossRender.status} / ${crossB.status}`;
  });

  await check('cors: preflight + actual requests from http://localhost:3000 on auth, rest, storage, functions (+ realtime upgrade) are allowed', async () => {
    const ORIGIN = 'http://localhost:3000';
    const wantHeaders = ['apikey', 'authorization', 'x-client-info', 'content-type', 'content-profile', 'accept-profile', 'prefer', 'range', 'x-upsert', 'x-supabase-api-version'];
    const paths = { auth: ['POST', '/auth/v1/signup'], rest: ['PATCH', '/rest/v1/some_table'], storage: ['POST', '/storage/v1/object/docs/x.txt'], functions: ['POST', '/functions/v1/hello'], realtime: ['GET', '/realtime/v1/websocket'] };
    for (const [svc, [method, path]] of Object.entries(paths)) {
      const r = await fetch(url(A, path), { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': method, 'access-control-request-headers': wantHeaders.join(', ') } });
      eq(r.status, 204, `preflight ${svc}`);
      eq(r.headers.get('access-control-allow-origin'), '*', `preflight ${svc} allow-origin`);
      const allowed = (r.headers.get('access-control-allow-headers') ?? '').toLowerCase();
      for (const h of wantHeaders) must(allowed.includes(h), `preflight ${svc}: ${h} not allowed (${allowed})`);
      must((r.headers.get('access-control-allow-methods') ?? '').includes(method), `preflight ${svc}: ${method} not allowed`);
    }
    const actual = {
      'auth settings': await fetch(url(A, '/auth/v1/settings'), { headers: { origin: ORIGIN, apikey: A.anon } }),
      'rest ok': await fetch(url(A, '/rest/v1/'), { headers: { origin: ORIGIN, apikey: A.anon, authorization: `Bearer ${A.anon}` } }),
      'rest 401': await fetch(url(A, '/rest/v1/'), { headers: { origin: ORIGIN, authorization: 'Bearer not.a.jwt' } }),
      'storage': await fetch(url(A, '/storage/v1/bucket'), { headers: { origin: ORIGIN, authorization: `Bearer ${A.service}` } }),
      'functions 401': await fetch(url(A, '/functions/v1/hello'), { headers: { origin: ORIGIN } }),
    };
    for (const [k, r] of Object.entries(actual)) eq(r.headers.get('access-control-allow-origin'), '*', `${k}: allow-origin (a duplicated header would read "*, *")`);
    must(/content-range/i.test(actual['rest ok'].headers.get('access-control-expose-headers') ?? ''), 'Content-Range is exposed');
    eq(actual['rest 401'].status, 401, 'error responses are readable too (status)');
    if (REALTIME) {
      const status = await new Promise((resolve) => {
        const req = httpRequest({ host: `${A.ref}.localhost`, port: 80, path: `/realtime/v1/websocket?apikey=${A.anon}&vsn=1.0.0`, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', Origin: ORIGIN } });
        req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('response', (res) => resolve(res.statusCode));
        req.on('error', () => resolve(0));
        req.end();
      });
      eq(status, 101, 'realtime websocket upgrade with a foreign Origin');
    }
    return 'preflight 204 on 5 services; "*" origin, one value, errors included';
  });

  const HELLO = (word) => `Deno.serve(async (req) => { const rest = await fetch(Deno.env.get('SUPABASE_URL') + '/rest/v1/', { headers: { apikey: Deno.env.get('SUPABASE_ANON_KEY') } }); return Response.json({ hello: '${word}', restStatus: rest.status, hasDbUrl: !!Deno.env.get('SUPABASE_DB_URL') }); });`;
  await check('functions: deploy hello via the API, call it with the anon key, wrong project key / no key rejected, redeploy, list, delete', async () => {
    for (const p of [A, B]) eq(api('GET', `/api/projects/${p.ref}/health`).json.services.functions.ok, true, `functions health of ${p.ref}`);
    const put = api('PUT', `/api/projects/${A.ref}/functions/hello`, HELLO('world'), 'text/plain');
    eq(put.status, 200, `deploy (${JSON.stringify(put.json)})`);
    const call = (p, key, extra = {}) => http(url(p, '/functions/v1/hello'), { headers: key ? { apikey: key, authorization: `Bearer ${key}`, ...extra } : extra });
    const ok = await call(A, A.anon);
    eq(ok.status, 200, `hello with A anon key (${ok.text.slice(0, 200)})`);
    eq(ok.json.hello, 'world', 'hello body');
    eq(ok.json.restStatus, 200, 'function reached its own project via SUPABASE_URL');
    eq(ok.json.hasDbUrl, true, 'SUPABASE_DB_URL present');
    eq((await call(A, A.token)).status, 200, 'hello with a signed-in user token');
    eq((await call(A, undefined)).status, 401, 'hello without a key');
    eq((await call(A, B.anon)).status, 401, 'hello with B anon key on A');
    eq((await http(url(A, '/functions/v1/nope'), { headers: { apikey: A.anon, authorization: `Bearer ${A.anon}` } })).status, 404, 'unknown function');
    // B runs its own router: A's key is refused there even though B has no such function
    eq((await call(B, A.anon)).status, 401, 'hello with A key on B');
    const put2 = api('PUT', `/api/projects/${A.ref}/functions/hello`, HELLO('again'), 'text/plain');
    eq(put2.status, 200, 'redeploy');
    eq((await call(A, A.anon)).json?.hello, 'again', 'redeployed source is served');
    eq(api('GET', `/api/projects/${A.ref}/functions`).json.map((f) => f.name).join(','), 'hello', 'function list');
    eq(api('PUT', `/api/projects/${A.ref}/functions/main`, 'x', 'text/plain').status, 422, 'main is reserved');
    const memberOf = psql('postgres', `select string_agg(g.rolname, ',' order by g.rolname) from pg_auth_members m join pg_roles r on r.oid=m.member join pg_roles g on g.oid=m.roleid where r.rolname='fn_${A.ref}'`);
    eq(memberOf, 'service_role', 'fn_ role memberships');
    eq(api('DELETE', `/api/projects/${A.ref}/functions/hello`).status, 200, 'delete function');
    eq((await call(A, A.anon)).status, 404, 'deleted function');
    eq(api('PUT', `/api/projects/${A.ref}/functions/hello`, HELLO('again'), 'text/plain').status, 200, 'deployed again for the pause test');
    eq(api('PUT', `/api/projects/${B.ref}/functions/hello`, HELLO('bee'), 'text/plain').status, 200, 'B deploy');
    eq((await call(B, B.anon)).json?.hello, 'bee', 'B own function');
    return 'deploy/call/redeploy/list/delete ok; fn_ is service_role only';
  });

  // OPTIONS carries no JWT, so it must never reach a function: the marker function records a row on EVERY invocation that gets through
  await check('functions: OPTIONS never reaches a function (204 from the router), every other method needs a key, CORS preflight intact', async () => {
    psql(`app_${A.ref}`, "create table public.fn_marker(id serial primary key, m text); grant all on public.fn_marker to service_role; grant usage, select on sequence public.fn_marker_id_seq to service_role; notify pgrst, 'reload schema'");
    const MARKER = `Deno.serve(async (req) => { const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'); const r = await fetch(Deno.env.get('SUPABASE_URL') + '/rest/v1/fn_marker', { method: 'POST', headers: { apikey: k, authorization: 'Bearer ' + k, 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify({ m: req.method }) }); return Response.json({ marker: r.status }); });`;
    eq(api('PUT', `/api/projects/${A.ref}/functions/marker`, MARKER, 'text/plain').status, 200, 'deploy marker');
    const rows = () => Number(psql(`app_${A.ref}`, 'select count(*) from public.fn_marker'));
    const fnUrl = (n) => url(A, `/functions/v1/${n}`);
    const withKey = { apikey: A.anon, authorization: `Bearer ${A.anon}` };

    // (c) with the right key the function runs (this proves the marker works, so "unchanged" below means something); PostgREST may need a moment to see the new table
    await waitFor('marker function with the anon key', async () => ((await http(fnUrl('marker'), { headers: withKey })).json?.marker === 201 ? true : undefined), 60_000, 1500);
    const base = rows();
    must(base >= 1, 'marker row written by an authorised call');
    eq((await http(fnUrl('marker'), { headers: withKey })).status, 200, 'GET with the anon key');
    eq(rows(), base + 1, 'authorised call leaves exactly one marker row');

    // (a) OPTIONS without a key: answered by the router with 204 and the CORS headers; the function never ran
    for (const [label, headers] of [['no headers', {}], ['origin only', { origin: 'http://localhost:3000' }], ['junk key', { apikey: 'junk', authorization: 'Bearer junk' }]]) {
      const res = await fetch(fnUrl('marker'), { method: 'OPTIONS', headers });
      eq(res.status, 204, `OPTIONS ${label}`);
      eq(res.headers.get('access-control-allow-origin'), '*', `OPTIONS ${label}: one allow-origin value`);
      await res.arrayBuffer();
    }
    const unknownOpts = await fetch(fnUrl('does-not-exist'), { method: 'OPTIONS' });
    eq(unknownOpts.status, 204, 'OPTIONS on an unknown function name is answered before any lookup');
    await unknownOpts.arrayBuffer();
    eq(rows(), base + 1, 'OPTIONS did not run the function');

    // (b) every other method without a key: 401, also for HEAD and for names that do not exist (no enumeration)
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH']) {
      eq((await http(fnUrl('marker'), { method })).status, 401, `${method} without a key`);
    }
    eq((await http(fnUrl('does-not-exist'))).status, 401, 'unknown function without a key is 401, not 404');
    eq((await http(fnUrl('marker'), { headers: { apikey: B.anon, authorization: `Bearer ${B.anon}` } })).status, 401, "another project's key");
    eq((await http(fnUrl('does-not-exist'), { headers: withKey })).status, 404, 'unknown function with a key is still 404');
    eq(rows(), base + 1, 'unauthenticated requests did not run the function');

    // (d) a real preflight (what a browser sends) still gets the full answer
    const pre = await fetch(fnUrl('marker'), { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, apikey, content-type, x-client-info' } });
    eq(pre.status, 204, 'preflight status');
    eq(pre.headers.get('access-control-allow-origin'), '*', 'preflight allow-origin (single value)');
    eq(pre.headers.get('access-control-allow-headers'), 'authorization, apikey, content-type, x-client-info', 'preflight echoes requested headers');
    must(/POST/.test(pre.headers.get('access-control-allow-methods') ?? ''), 'preflight allow-methods');
    await pre.arrayBuffer();
    eq(rows(), base + 1, 'preflight did not run the function');
    eq(api('DELETE', `/api/projects/${A.ref}/functions/marker`).status, 200, 'delete marker function');
    return `OPTIONS x4 -> 204 with the function untouched (${base + 1} marker rows, all from the authorised calls); 6 methods + unknown name -> 401`;
  });

  // F4: one temp file name per function used to make parallel deploys fail or interleave
  await check('functions: 8 concurrent deploys of one name all succeed, the stored source is byte for byte one of them and runs, no temp file is left', async () => {
    // big enough that a partial write is visible, and of a different length per version
    // the same function builds the bodies here and in the controlplane container: they are too large for a command line
    const bodiesOf = () => Array.from({ length: 8 }, (_, i) => `Deno.serve(() => new Response("v${i}"));\n` + `// padding of version ${i}\n`.repeat(1500 + i));
    const bodies = bodiesOf();
    const statuses = JSON.parse(inCp(`Promise.all((${bodiesOf})().map((body) => fetch('http://127.0.0.1:8080/api/projects/${A.ref}/functions/race', { method: 'PUT', headers: { authorization: 'Bearer ' + process.env.CONTROLPLANE_TOKEN, 'content-type': 'text/plain' }, body }).then((r) => r.status))).then((s) => console.log(JSON.stringify(s)))`));
    eq(statuses.join(','), '200,200,200,200,200,200,200,200', 'concurrent PUT statuses');
    const files = inCp(`console.log(require('fs').readdirSync('/functions-data/${A.ref}/race').join(','))`);
    eq(files, 'index.ts', 'files in the function directory');
    const stored = Buffer.from(inCp(`console.log(require('fs').readFileSync('/functions-data/${A.ref}/race/index.ts').toString('base64'))`), 'base64').toString('utf8');
    const winner = bodies.indexOf(stored);
    must(winner >= 0, `the stored source (${stored.length} bytes, starts ${JSON.stringify(stored.slice(0, 50))}) is not one of the submitted bodies`);
    const res = await http(url(A, '/functions/v1/race'), { headers: { apikey: A.anon, authorization: `Bearer ${A.anon}` } });
    eq(res.status, 200, `calling the raced function (${res.text.slice(0, 200)})`);
    eq(res.text, `v${winner}`, 'served version');
    eq(api('DELETE', `/api/projects/${A.ref}/functions/race`).status, 200, 'delete race function');
    return `8x PUT 200, one file, ${stored.length} bytes equal to body v${winner}, invoked: v${winner}`;
  });

  await check('realtime: A broadcast + Postgres Changes work through its own tenant; A key on B is rejected', async () => {
    if (!REALTIME) return 'skipped: realtime not enabled in .env';
    psql(`app_${A.ref}`, 'create table public.rt_e2e(id serial primary key, v text); grant select on public.rt_e2e to anon; alter publication supabase_realtime add table public.rt_e2e');
    const got = await wsSession(A.ref, A.anon, () => psql(`app_${A.ref}`, "insert into public.rt_e2e(v) values ('x')"));
    must(got.includes('joined') && got.includes('broadcast'), `A broadcast round trip: ${got.join(',')}`);
    must(got.includes('pg:INSERT'), `A Postgres Changes event missing: ${got.join(',')}`);
    // B's own key first: otherwise a Realtime that refuses everyone on B would look like isolation
    const own = await wsSession(B.ref, B.anon, undefined, 6000);
    must(own.includes('joined'), `B's own anon key did not join a channel on B: ${own.join(',') || 'nothing'}`);
    eq(await wsUpgradeStatus(B.ref, B.anon), 101, "upgrade on B with B's key");
    eq(await wsUpgradeStatus(B.ref, A.anon), 401, "upgrade on B with A's key");
    const cross = await wsSession(B.ref, A.anon, undefined, 4000);
    must(!cross.includes('joined'), `A's anon key joined a channel on B: ${cross.join(',')}`);
    return `A: ${got.join(',')}; B key on B: joined; A key on B: upgrade 401`;
  });

  await check('race: concurrent pause/resume/delete calls are check-and-set (exactly one passes)', async () => {
    // both requests leave the control plane container at once, so they hit the API in the same instant
    const both = (path, n = 2) => JSON.parse(inCp(`const f=()=>fetch('http://127.0.0.1:8080${path}',{method:'POST',headers:{authorization:'Bearer '+process.env.CONTROLPLANE_TOKEN}}).then(r=>r.status);Promise.all(Array.from({length:${n}},f)).then(s=>console.log(JSON.stringify(s)))`)).sort();
    const probe = await createProject('e2e-race', { functions: false, storage: false, realtime: false });
    await waitStatus(probe, 'ACTIVE', 240_000);
    eq(both(`/api/projects/${probe}/pause`, 3).join(','), '202,409,409', 'three concurrent pause calls');
    await waitStatus(probe, 'PAUSED', 60_000);
    eq(both(`/api/projects/${probe}/resume`, 3).join(','), '202,409,409', 'three concurrent resume calls');
    await waitStatus(probe, 'ACTIVE', 180_000);
    const del = JSON.parse(inCp(`const f=()=>fetch('http://127.0.0.1:8080/api/projects/${probe}',{method:'DELETE',headers:{authorization:'Bearer '+process.env.CONTROLPLANE_TOKEN}}).then(r=>r.status);Promise.all([f(),f()]).then(s=>console.log(JSON.stringify(s)))`));
    eq(del.join(','), '202,202', 'two concurrent deletes both answer 202');
    await waitStatus(probe, 'GONE', 180_000);
    eq(psql('postgres', `select count(*) from pg_roles where rolname like '%\\_${probe}'`), '0', 'roles of the raced project');
    return 'pause x3: 202,409,409; resume x3: 202,409,409; delete x2: 202,202 and the project is gone';
  });

  // F1: the create task's completion used to write ACTIVE over a DELETING set by a DELETE that arrived meanwhile
  await check('delete during create: the status never becomes ACTIVE after DELETING, and the project ends gone with nothing left', async () => {
    const probe = await createProject('e2e-delete-during-create', { functions: false, storage: false, realtime: false });
    eq(statusOf(probe), 'CREATING', 'status right after POST');
    eq(api('DELETE', `/api/projects/${probe}`).status, 202, 'DELETE while CREATING');
    const seen = [];
    await waitFor('project gone', () => { const s = statusOf(probe); if (seen.at(-1) !== s) seen.push(s); return s === 'GONE' ? true : undefined; }, 300_000, 500);
    must(!seen.includes('ACTIVE') && !seen.includes('FAILED'), `status sequence ${seen.join(' > ')}`);
    eq(psql('postgres', `select count(*) from pg_database where datname='app_${probe}'`), '0', 'database');
    eq(psql('postgres', `select count(*) from pg_roles where rolname like '%\\_${probe}'`), '0', 'roles');
    eq(docker(['ps', '-aq', '--filter', `label=multibase.project=${probe}`]).out, '', 'containers');
    return `status sequence: ${seen.join(' > ')}`;
  });

  await check('functions router: the container label equals the sha256 of functions/main/index.ts (what the container loaded)',async () => {
    const want = createHash('sha256').update(readFileSync(join(root, 'functions/main/index.ts'))).digest('hex');
    eq(docker(['inspect', '-f', '{{index .Config.Labels "multibase.router"}}', `functions-${A.ref}`]).out, want, 'multibase.router label of functions-A');
    // its own project host is a link to the gateway container, not the host's published port (which a Linux engine cannot reach)
    eq(docker(['inspect', '-f', '{{json .HostConfig.ExtraHosts}}|{{range .NetworkSettings.Networks}}{{json .Links}}{{end}}', `functions-${A.ref}`]).out, `null|["multibase-caddy-1:${A.ref}.localhost"]`, 'hosts and links of functions-A');
    return want.slice(0, 12);
  });

  let bEventTriggers = [];
  await check('pause -> 503 -> resume -> 200', async () => {
    bEventTriggers = installTrap(B.ref, { eventTriggers: true });
    eq(api('POST', `/api/projects/${B.ref}/pause`).status, 202, 'pause');
    await waitStatus(B.ref, 'PAUSED', 60_000);
    eq(psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${B.ref}'`), '0', 'pooler tenant while paused');
    // the periodic repair removes a tenant that exists for a PAUSED project (here re-registered behind its back), within a few cycles
    inCp(`import('/app/controlplane/dist/pooler.js').then((m) => new m.PoolerAdmin(process.env.SUPAVISOR_API_JWT_SECRET).putTenant({ ref: '${B.ref}', database: 'app_${B.ref}', pgbouncerPassword: process.env.PGBOUNCER_PASSWORD, serverVersion: '17' }))`);
    await waitFor('pooler tenant of the paused project removed by the repair loop', () => (psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${B.ref}'`) === '0' ? true : undefined), 30_000, 1000);
    await sleep(7000); // two more cycles: it must stay gone
    eq(psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${B.ref}'`), '0', 'pooler tenant of a paused project after reconcile cycles');
    // F3: retention covers PAUSED projects and runs at control-plane startup (not only on the daily interval)
    const audit = (where) => Number(psql(`app_${B.ref}`, `select count(*) from auth.audit_log_entries where payload->>'e2e' = '${where}'`));
    psql(`app_${B.ref}`, "insert into auth.audit_log_entries(instance_id, id, payload, created_at) values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), '{\"e2e\":\"old\"}', now() - interval '100 days'), ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), '{\"e2e\":\"new\"}', now() - interval '1 day')");
    eq(audit('old'), 1, 'old audit row inserted');
    docker(['restart', CP]);
    await waitFor('control plane back', () => { try { return api('GET', '/api/projects').status === 200; } catch { return false; } }, 90_000, 1000);
    await waitFor('old audit row of the PAUSED project purged at startup', () => (audit('old') === 0 ? true : undefined), 90_000, 1000);
    eq(audit('new'), 1, 'recent audit row kept');
    eq(statusOf(B.ref), 'PAUSED', 'B still paused after the control plane restart');
    eq((await http(url(B, '/rest/v1/'))).status, 503, 'paused project');
    // a browser app must still be able to read the 503 (and be answered its preflight) while the project is paused
    const pausedPre = await fetch(url(B, '/rest/v1/x'), { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'GET', 'access-control-request-headers': 'apikey' } });
    eq(pausedPre.status, 204, 'paused project preflight');
    eq(pausedPre.headers.get('access-control-allow-origin'), '*', 'paused project preflight allow-origin');
    const pausedGet = await fetch(url(B, '/rest/v1/'), { headers: { origin: 'http://localhost:3000' } });
    eq(pausedGet.headers.get('access-control-allow-origin'), '*', 'paused 503 allow-origin');
    eq((await http(url(B, '/functions/v1/hello'), { headers: { apikey: B.anon } })).status, 503, 'paused project functions route');
    eq(docker(['inspect', '-f', '{{.State.Running}}', `functions-${B.ref}`]).out, 'false', 'functions container stopped while paused');
    eq((await http(url(A, '/rest/v1/'), { headers: { apikey: A.anon } })).status, 200, 'A while B paused');
    eq(api('POST', `/api/projects/${B.ref}/resume`).status, 202, 'resume');
    await waitStatus(B.ref, 'ACTIVE', 180_000);
    eq(psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${B.ref}'`), '1', 'pooler tenant after resume');
    eq(psqlVia({ ...poolerLogin(B.ref), sql: 'select 1' }).out, '1', 'query through the pooler after resume');
    eq((await http(url(B, '/rest/v1/'))).status, 200, 'resumed project');
    const fnAfter = await http(url(B, '/functions/v1/hello'), { headers: { apikey: B.anon, authorization: `Bearer ${B.anon}` } });
    eq(fnAfter.status, 200, `B function after resume (${fnAfter.text.slice(0, 120)})`);
  });

  await check('recovery (--recovery): compose down + up, then restart of every multibase container: routes and services return with no manual step', async () => {
    if (!RECOVERY) return 'skipped: run with --recovery (restarts the whole stack, adds ~3 min)';
    const demo = api('GET', '/api/projects').json.find((p) => p.name === 'demo' && p.status === 'ACTIVE');
    const targets = [{ ref: A.ref, anon: A.anon, label: 'A' }, { ref: B.ref, anon: B.anon, label: 'B' }];
    if (demo) targets.push({ ref: demo.ref, anon: api('GET', `/api/projects/${demo.ref}/keys`).json.anon_key, label: 'demo' });
    // time until every project answers GET /rest/v1/ with 200 through Caddy, then until the control plane reports everything healthy
    async function recoverTimes(t0) {
      const firstOk = {};
      let allHealthyAt;
      for (;;) {
        const elapsed = Date.now() - t0;
        if (elapsed > 420_000) throw new Error(`not recovered after 420 s (serving: ${JSON.stringify(firstOk)})`);
        for (const t of targets) {
          if (firstOk[t.label] !== undefined) continue;
          try { if ((await http(url(t, '/rest/v1/'), { headers: { apikey: t.anon } })).status === 200) firstOk[t.label] = elapsed; } catch { /* stack still down */ }
        }
        if (Object.keys(firstOk).length === targets.length) {
          try {
            const bad = targets.filter((t) => api('GET', `/api/projects/${t.ref}/health`).json?.ok !== true);
            if (bad.length === 0) { allHealthyAt = Date.now() - t0; break; }
          } catch { /* control plane not up yet */ }
        }
        await sleep(500);
      }
      return { firstOk, allHealthyAt };
    }
    let loginRetries = 0;
    async function verifyData() {
      // GoTrue's /health does not touch the database, so the first login after a database restart can meet a stale pooled connection (one 500, measured); a client retry is the normal answer
      let login;
      for (let i = 0; i < 4; i++) {
        login = await http(url(A, '/auth/v1/token?grant_type=password'), { method: 'POST', headers: jsonHeaders({ apikey: A.anon }), body: { email: A.email, password: PW } });
        if (login.status === 200) break;
        loginRetries++;
        await sleep(1500);
      }
      eq(login.status, 200, 'A user can still log in (data survived)');
      const fn = await http(url(A, '/functions/v1/hello'), { headers: { apikey: A.anon, authorization: `Bearer ${A.anon}` } });
      eq(fn.status, 200, `A function after recovery (${fn.text.slice(0, 100)})`);
      eq(fn.json.restStatus, 200, 'A function reaches its own project after recovery (the gateway container was recreated)');
      const pooled = psqlVia({ ...poolerLogin(A.ref), sql: 'select v from public.pooled_a' });
      eq(pooled.out, 'via pooler', `pooler query after recovery (${pooled.err.slice(0, 150)})`);
      eq((await http(url(A, '/storage/v1/bucket'), { headers: { authorization: `Bearer ${A.service}` } })).status, 200, 'storage after recovery');
    }
    const compose = (...args) => spawnSync('docker', ['compose', '--project-directory', root, '-f', join(root, 'compose.yaml'), ...args], { encoding: 'utf8' });

    // 1. compose down + up (per-project containers are not compose services: they keep running)
    // down and up are one unit: whatever happens between them (or in a failed down), the stack is brought back up before this check
    // ends, and if that fails too the run says so loudly and stops, because every later check would run against a dead stack
    const t1 = Date.now();
    let downTook = 0;
    let upCmdTook = 0;
    let t2 = Date.now();
    try {
      const down = compose('down');
      must(down.status === 0, `compose down: ${down.stderr.slice(-300)}`);
      downTook = Date.now() - t1;
      t2 = Date.now();
      const up = compose('up', '-d');
      must(up.status === 0, `compose up: ${up.stderr.slice(-300)}`);
      upCmdTook = Date.now() - t2;
    } catch (err) {
      const restore = compose('up', '-d');
      if (restore.status !== 0) {
        console.error('\n!!!!!! RECOVERY CHECK LEFT THE STACK DOWN: `docker compose up -d` failed again. Fix it by hand; the remaining checks are aborted.');
        console.error(restore.stderr.slice(-500));
        STACK_BROKEN = true;
      }
      throw err;
    }
    const r1 = await recoverTimes(t2);
    await verifyData();

    // 2. docker restart of every multibase container at once (compose services and per-project containers)
    // per-project containers: only THIS installation's (install label, or for unlabelled legacy ones its multibase-apps network), the
    // same selection scripts/teardown.mjs uses; another installation's containers on this daemon are not ours to restart
    const own = selectInstallContainers(installId(root), { running: true });
    const ids = [...docker(['ps', '-q', '--filter', 'label=com.docker.compose.project=multibase']).out.split('\n'), ...own.remove.map((c) => c.id)].filter(Boolean);
    if (own.skipped.length > 0) console.log(`  recovery: not restarting ${own.skipped.length} container(s) of other installations: ${own.skipped.map((c) => c.name).join(', ')}`);
    must(ids.length > 0, 'no multibase container is running after compose up: nothing to restart (the restart half would be vacuous)');
    const t3 = Date.now();
    // a restart that fails (spawn error, non-zero exit) fails the check, it is not "done"
    await Promise.all(
      ids.map(
        (id) =>
          new Promise((resolve, reject) => {
            const c = spawn('docker', ['restart', id], { stdio: ['ignore', 'ignore', 'pipe'] });
            let err = '';
            c.stderr.on('data', (d) => (err += d));
            c.on('error', reject);
            c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`docker restart ${id.slice(0, 12)} exited ${code}: ${err.slice(-200)}`))));
          }),
      ),
    );
    const restartCmdTook = Date.now() - t3;
    const r2 = await recoverTimes(t3);
    await verifyData();
    const fmt = (o) => Object.entries(o).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join(', ');
    return `first-login retries after restarts: ${loginRetries}; down ${(downTook / 1000).toFixed(0)}s, up -d ${(upCmdTook / 1000).toFixed(0)}s; serving after up: ${fmt(r1.firstOk)}; all healthy ${(r1.allHealthyAt / 1000).toFixed(0)}s. restart of ${ids.length} containers (${(restartCmdTook / 1000).toFixed(0)}s): serving ${fmt(r2.firstOk)}; all healthy ${(r2.allHealthyAt / 1000).toFixed(0)}s`;
  });

  await check('tenant triggers vs the control plane (audit purge, ensureDatabase on restart and resume): never a superuser', async () => {
    try {
      const rows = trapRows(B.ref);
      mustNeverBeSuperuser(rows);
      must(rows.some((r) => r.src === 'audit_log_entries' && r.who === `auth_${B.ref}` && r.app === 'multibase-audit-purge'), `the audit purge did not fire the trap as auth_${B.ref}: ${JSON.stringify(rows)}`);
      return `${rows.length} distinct trap records, none superuser; event triggers the owner could create: ${bEventTriggers.join(', ') || 'none'}`;
    } finally {
      dropTrap(B.ref);
    }
  });

  await check('per-user erasure leaves no rows (auth.*, audit log, storage objects, files)', async () => {
    const before = Number(psql(`app_${A.ref}`, `select count(*) from auth.users where id='${A.userId}'`));
    eq(before, 1, 'user exists before');
    must(Number(psql(`app_${A.ref}`, `select count(*) from auth.audit_log_entries where payload::text like '%${A.userId}%'`)) > 0, 'no audit entries before erasure (test would be vacuous)');
    must(Number(psql(`app_${A.ref}`, `select count(*) from auth.identities where user_id='${A.userId}'`)) > 0, 'no identity before erasure');
    // a second user in the same project: everything that is hers must survive the erasure of A's user
    const signupC = await http(url(A, '/auth/v1/signup'), { method: 'POST', headers: jsonHeaders({ apikey: A.anon }), body: { email: C.email, password: PW } });
    eq(signupC.status, 200, 'signup of the bystander');
    C.userId = signupC.json.user.id;
    const upC = await http(url(A, '/storage/v1/object/docs/c.txt'), { method: 'POST', headers: { authorization: `Bearer ${signupC.json.access_token}`, 'content-type': 'text/plain' }, body: 'hello from the bystander' });
    eq(upC.status, 200, `bystander upload (${upC.text.slice(0, 120)})`);
    // on disk: one or more files per object, found by the object's name under this project's storage tenant
    const diskFiles = (name) => Number(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -type f -path '*${A.ref}*' -path '*/docs/${name}*' | wc -l`]).out);
    const rowsOf = (uid) => Number(psql(`app_${A.ref}`, `select count(*) from storage.objects where owner_id='${uid}'`));
    const A_FILES = ['hello.txt', 'pic.png', 'res.txt'];
    // a resumable upload nobody owns stays, sidecar included; one that was deleted again must lose the sidecar Storage leaves behind
    await tusUpload(A.ref, A.service, 'docs', 'keep.txt', 'resumable, nobody owns it');
    await tusUpload(A.ref, A.service, 'docs', 'gone.txt', 'resumable, deleted again');
    eq((await http(url(A, '/storage/v1/object/docs/gone.txt'), { method: 'DELETE', headers: { authorization: `Bearer ${A.service}` } })).status, 200, 'delete gone.txt');
    for (const n of A_FILES) must(diskFiles(n) >= 1, `no file on disk for ${n} before erasure (the test would be vacuous; layout changed?)`);
    must(diskFiles('c.txt') >= 1, 'no file on disk for the bystander before erasure');
    eq(rowsOf(A.userId), 3, 'objects owned by the erased user before');
    eq(diskFiles('res.txt'), 2, 'a resumable upload is an object file and a sidecar (the sidecar checks would be vacuous)');
    eq(diskFiles('gone.txt'), 1, 'the sidecar Storage leaves after a delete (the sweep check would be vacuous)');
    eq(rowsOf(C.userId), 1, 'objects owned by the bystander before');
    const cBefore = diskFiles('c.txt');
    // attributable personal data of each user, in the places the erasure claims to cover: phone (auth.users), IP (sessions, audit log),
    // OAuth flow state (user_id column), audit payload (actor_id)
    const PHONE_A = '+33700000001';
    const PHONE_C = '+33700000002';
    for (const [u, phone, ip] of [[A, PHONE_A, '203.0.113.7'], [C, PHONE_C, '203.0.113.8']]) {
      psql(
        `app_${A.ref}`,
        `update auth.users set phone='${phone}' where id='${u.userId}';
         insert into auth.sessions (id, user_id, ip) values (gen_random_uuid(), '${u.userId}', '${ip}');
         insert into auth.flow_state (id, user_id, auth_code, code_challenge_method, code_challenge, provider_type, authentication_method) values (gen_random_uuid(), '${u.userId}', 'code-${u.userId}', 's256', 'challenge', 'e2e', 'oauth');
         insert into auth.audit_log_entries (instance_id, id, payload, ip_address) values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), '{"actor_id":"${u.userId}","action":"e2e_seed"}', '${ip}')`,
      );
    }
    const personal = (u, ip, phone) => ({
      phone: Number(psql(`app_${A.ref}`, `select count(*) from auth.users where phone='${phone}'`)),
      sessionIp: Number(psql(`app_${A.ref}`, `select count(*) from auth.sessions where user_id='${u.userId}' and ip='${ip}'`)),
      flow: Number(psql(`app_${A.ref}`, `select count(*) from auth.flow_state where user_id='${u.userId}'`)),
      auditIp: Number(psql(`app_${A.ref}`, `select count(*) from auth.audit_log_entries where ip_address='${ip}'`)),
    });
    const seeded = { a: personal(A, '203.0.113.7', PHONE_A), c: personal(C, '203.0.113.8', PHONE_C) };
    for (const [who, s] of Object.entries(seeded)) must(s.phone === 1 && s.sessionIp === 1 && s.flow === 1 && s.auditIp === 1, `seed of ${who} incomplete: ${JSON.stringify(s)}`);

    // the id is sent in UPPER case: the route accepts it and must erase the lower-case user all the same (Postgres text compares)
    const r = api('DELETE', `/api/projects/${A.ref}/users/${A.userId.toUpperCase()}`);
    eq(r.status, 200, `erasure (${JSON.stringify(r.json)})`);
    eq(r.json.auth_user_deleted, true, 'GoTrue deleted the account');
    must(r.json.storage_objects >= 2, `storage objects erased: ${r.json.storage_objects}`);
    // the erased user: every file and row gone
    for (const n of A_FILES) eq(diskFiles(n), 0, `file of the erased user still on disk: ${n}`);
    eq(diskFiles('gone.txt'), 0, 'sidecar of the deleted object');
    eq(diskFiles('keep.txt'), 2, 'a live resumable object keeps its file and sidecar');
    eq(rowsOf(A.userId), 0, 'objects of the erased user');
    eq(JSON.stringify(personal(A, '203.0.113.7', PHONE_A)), JSON.stringify({ phone: 0, sessionIp: 0, flow: 0, auditIp: 0 }), 'phone / session IP / flow state / audit IP of the erased user');
    // the bystander: nothing of hers was touched
    eq(diskFiles('c.txt'), cBefore, "bystander's file on disk");
    eq(rowsOf(C.userId), 1, "bystander's object row");
    eq(JSON.stringify(personal(C, '203.0.113.8', PHONE_C)), JSON.stringify(seeded.c), "bystander's phone / session IP / flow state / audit IP");
    const stillThere = await http(url(A, '/storage/v1/object/docs/c.txt'), { headers: { authorization: `Bearer ${A.service}` } });
    eq(stillThere.status, 200, "bystander's object is still downloadable");
    eq(stillThere.text, 'hello from the bystander', "bystander's object content");
    eq(Number(psql(`app_${A.ref}`, `select count(*) from auth.users where id='${A.userId}'`)), 0, 'auth.users rows');
    // every auth column that can hold the erased user's identifier, phone or IP is scanned for her seeded value; the bystander's own
    // phone/IP values (a different value in the same columns) must still be there, so a scan that matches nothing cannot pass vacuously
    const cols = psql(`app_${A.ref}`, "select table_name || '.' || column_name from information_schema.columns where table_schema='auth' and column_name in ('user_id','email','phone','ip_address','ip')").split('\n');
    const preds = (alias) => ({
      user_id: [`user_id::text='${A.userId}'`, `user_id::text='${C.userId}'`],
      email: [`email::text='${A.email}'`, `email::text='${C.email}'`],
      phone: [`phone::text='${PHONE_A}'`, `phone::text='${PHONE_C}'`],
      ip_address: [`ip_address::text='203.0.113.7'`, `ip_address::text='203.0.113.8'`],
      ip: [`host(ip)='203.0.113.7'`, `host(ip)='203.0.113.8'`], // inet: ::text would append /32
    })[alias];
    let scanned = 0;
    const bystanderSeen = new Set();
    for (const tc of cols) {
      const [t, c] = tc.split('.');
      const [erased, bystander] = preds(c);
      eq(Number(psql(`app_${A.ref}`, `select count(*) from auth."${t}" where ${erased}`)), 0, `auth.${t}.${c}`);
      if (Number(psql(`app_${A.ref}`, `select count(*) from auth."${t}" where ${bystander}`)) > 0) bystanderSeen.add(c);
      scanned++;
    }
    for (const c of ['user_id', 'phone', 'ip_address', 'ip']) must(bystanderSeen.has(c), `no bystander value in any auth.*.${c} column after the erasure: the scan of ${c} proves nothing, or her data was erased too`);
    eq(Number(psql(`app_${A.ref}`, `select count(*) from auth.audit_log_entries where payload::text like '%${A.userId}%' or payload::text like '%${A.email}%'`)), 0, 'audit_log_entries mentioning the user');
    eq(Number(psql(`app_${A.ref}`, `select count(*) from storage.objects where owner_id='${A.userId}'`)), 0, 'storage.objects rows');
    return `${scanned} user_id/email/phone/ip columns scanned, plus audit payloads; ${A_FILES.length} files of the erased user gone, the bystander's file and rows intact`;
  });

  await check('per-user erasure under hostile tenant triggers: runs as auth_<ref>, never a superuser; a suppressed DELETE is an error, not a success', async () => {
    const ghost = '11111111-2222-4333-8444-555555555555'; // no such account: every DELETE of the erasure still runs
    const left = () => psql(`app_${A.ref}`, `select count(*) from auth.refresh_tokens where user_id = '${ghost}'`);
    try {
      installTrap(A.ref);
      const r = api('DELETE', `/api/projects/${A.ref}/users/${ghost}`);
      eq(r.status, 200, `erasure (${JSON.stringify(r.json)})`);
      const rows = trapRows(A.ref);
      mustNeverBeSuperuser(rows);
      for (const t of ['refresh_tokens', 'audit_log_entries']) must(rows.some((x) => x.src === t && x.who === `auth_${A.ref}` && x.app === 'multibase-erasure'), `the erasure did not fire the trap on auth.${t} as auth_${A.ref}: ${JSON.stringify(rows)}`);
      // a trigger that makes the DELETE silently do nothing
      psql(`app_${A.ref}`, `insert into auth.refresh_tokens (token, user_id) values ('e2e-ghost', '${ghost}')`);
      owner(A.ref, [
        'create function public.e2e_keep() returns trigger language plpgsql as $f$ begin return null; end $f$',
        'create trigger e2e_keep before delete on auth.refresh_tokens for each row execute function public.e2e_keep()',
      ]);
      const kept = api('DELETE', `/api/projects/${A.ref}/users/${ghost}`);
      eq(left(), '1', 'the suppressed row (the check would be vacuous without it)');
      must(kept.status >= 500, `erasure reported ${kept.status} although the user's rows remain`);
      owner(A.ref, 'drop function public.e2e_keep() cascade');
      eq(api('DELETE', `/api/projects/${A.ref}/users/${ghost}`).status, 200, 'erasure once the suppression is gone');
      eq(left(), '0', 'refresh tokens of the erased id');
      return `${rows.length} distinct trap records, none superuser; suppressed DELETE -> ${kept.status}`;
    } finally {
      dropTrap(A.ref);
    }
  });

  await check('crash during create: restart control plane mid-create -> clean outcome, no orphans', async () => {
    const ref = await createProject('e2e-crash', { functions: false });
    // kill as soon as the project database exists, i.e. between create steps 2 and 6
    await waitFor('app database to appear', () => psql('postgres', `select count(*) from pg_database where datname='app_${ref}'`) === '1' || undefined, 60_000, 150);
    const atKill = psql('multibase', `select status from projects where ref='${ref}'`);
    docker(['kill', CP]);
    docker(['start', CP]);
    must(atKill === 'CREATING', `create had already finished at kill time (${atKill}); crash window missed`);
    await waitFor('control plane back', () => { try { return api('GET', '/api/projects').status === 200; } catch { return false; } }, 90_000);
    await waitFor(`${ref} settled`, () => ['ACTIVE', 'FAILED'].includes(statusOf(ref)) || undefined, 240_000);
    const st = statusOf(ref);
    if (st === 'ACTIVE') {
      // a create that survived the crash must be a working project, not just a row that says so
      const h = api('GET', `/api/projects/${ref}/health`).json;
      must(h.ok === true, `ACTIVE after the crash but unhealthy: ${JSON.stringify(h.services)}`);
      const keys = api('GET', `/api/projects/${ref}/keys`).json;
      const rest = await http(url({ ref }, '/rest/v1/'), { headers: { apikey: keys.anon_key } });
      eq(rest.status, 200, 'GET /rest/v1/ on the recovered project');
      const signup = await http(url({ ref }, '/auth/v1/signup'), { method: 'POST', headers: jsonHeaders({ apikey: keys.anon_key }), body: { email: `crash-${Date.now()}@example.com`, password: PW } });
      eq(signup.status, 200, `signup on the recovered project (${signup.text.slice(0, 120)})`);
    } else {
      eq(st, 'FAILED', 'settled status');
      eq(psql('postgres', `select count(*) from pg_database where datname='app_${ref}'`), '0', 'orphan database');
      eq(psql('postgres', `select count(*) from pg_roles where rolname like '%\\_${ref}'`), '0', 'orphan roles');
      eq(docker(['ps', '-aq', '--filter', `label=multibase.project=${ref}`]).out, '', 'orphan containers');
      eq(psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${ref}'`), '0', 'orphan pooler tenant');
      eq(inCp(`const http=require('http');http.get({socketPath:'/run/caddy-admin/admin.sock',path:'/config/apps/http/servers/srv0/routes',headers:{host:'localhost'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>console.log(b.includes('proj-${ref}')?'PRESENT':'ABSENT'))})`), 'ABSENT', 'orphan caddy route');
      eq(inCp(`fetch('http://storage:5001/tenants/${ref}',{headers:{apikey:process.env.STORAGE_ADMIN_KEY}}).then(r=>console.log(r.status))`), '404', 'orphan storage tenant');
      eq(docker(['exec', STORAGE, 'sh', '-c', `find /var/lib/storage -path '*${ref}*' | wc -l`]).out, '0', 'orphan storage files');
      eq(inCp(`console.log(require('fs').existsSync('/functions-data/${ref}'))`), 'false', 'orphan functions directory');
    }
    api('DELETE', `/api/projects/${ref}`);
    await waitStatus(ref, 'GONE', 180_000);
    return `status at kill: ${atKill}; settled as ${st}`;
  });

  // A registry restored from an older backup is nonempty and does not know newer projects: their data must survive a control-plane start.
  await check('reconcile: an orphan database (no registry row) is logged once with [ORPHAN] and left in place unless MULTIBASE_RECONCILE_PRUNE=1', async () => {
    const prune = docker(['exec', CP, 'printenv', 'MULTIBASE_RECONCILE_PRUNE']).out;
    if (prune === '1') return 'skipped: MULTIBASE_RECONCILE_PRUNE=1 in the control plane (pruning is the intended behaviour there)';
    const orphan = Array.from({ length: 10 }, () => String.fromCharCode(97 + randomInt(26))).join('');
    eq(psql('postgres', `select count(*) from pg_database where datname='app_${orphan}'`), '0', 'the random orphan name is already taken');
    // from template0: template1 is held open by the control plane's admin pool, and a copy of it would fail
    psql('postgres', `create database app_${orphan} template template0`);
    try {
      const since = new Date(Date.now() - 1000).toISOString();
      docker(['restart', CP]);
      await waitFor('control plane back', () => { try { return api('GET', '/api/projects').status === 200; } catch { return false; } }, 90_000);
      const logs = await waitFor('the [ORPHAN] log line', () => {
        const l = docker(['logs', '--since', since, CP]);
        const text = `${l.out}\n${l.err}`;
        return text.includes(`[ORPHAN] ${orphan}`) ? text : undefined;
      }, 120_000, 2000);
      eq(logs.split('\n').filter((l) => l.startsWith(`[ORPHAN] ${orphan}`)).length, 1, 'number of [ORPHAN] lines for the orphan in this run');
      eq(psql('postgres', `select count(*) from pg_database where datname='app_${orphan}'`), '1', 'the orphan database was dropped without MULTIBASE_RECONCILE_PRUNE=1');
      return `orphan app_${orphan} reported and kept`;
    } finally {
      try { psql('postgres', `drop database if exists app_${orphan}`); } catch (e) { results.push({ name: `cleanup of the orphan database app_${orphan}`, ok: false, detail: e.message }); }
    }
  });

  const projectsToDelete = [A, B];
  for (const p of projectsToDelete) {
    await check(`delete ${p === A ? 'A' : 'B'}: no database, role, container, route, tenant or object file left`, async () => {
      eq(api('DELETE', `/api/projects/${p.ref}`).status, 202, 'delete');
      await waitStatus(p.ref, 'GONE', 180_000);
      eq(psql('postgres', `select count(*) from pg_database where datname='app_${p.ref}'`), '0', 'database');
      eq(psql('_supabase', `select count(*) from _supavisor.tenants where external_id='${p.ref}'`), '0', 'pooler tenant');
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
      eq(inCp(`console.log(require('fs').existsSync('/functions-data/${p.ref}'))`), 'false', 'functions source directory');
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
// a skipped check is not a pass: the three counts are reported apart, and --require-full turns any skip into a failure
const skipped = results.filter((r) => r.ok && r.skipped).length;
const failed = results.filter((r) => !r.ok).length;
const passed = results.length - failed - skipped;
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped (of ${results.length})`);
if (REQUIRE_FULL && skipped > 0) console.log(`--require-full: ${skipped} skipped check(s) count as failures`);
process.exit(failed === 0 && !(REQUIRE_FULL && skipped > 0) ? 0 : 1);
