#!/usr/bin/env node
// Basic load check (docs/measurements.md): creates 2 projects, then
//   1. 200 concurrent REST reads (x5 rounds) through Caddy on project L1 while L2 sits idle (L2 latency is sampled too, to see cross-project impact),
//   2. a burst of 30 concurrent signups, then 30 concurrent password logins, on L1,
// while sampling Postgres connections (total and per role family) every 250 ms. Prints a markdown table; deletes both projects.
// The control-plane API is called through `docker exec`, so no secret is read or printed here.
import { execFileSync, spawnSync } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args) => { const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }; };
const cid = (svc) => execFileSync('docker', ['ps', '-q', '--filter', `label=com.docker.compose.service=${svc}`, '--filter', 'label=com.docker.compose.project=multibase'], { encoding: 'utf8' }).trim().split('\n')[0];
const CP = cid('controlplane');
const DB = cid('db');
if (!CP || !DB) { console.error('stack is not running'); process.exit(2); }

const SCRIPT = `const [m,p,b]=process.argv.slice(1);fetch('http://127.0.0.1:8080'+p,{method:m,headers:{authorization:'Bearer '+process.env.CONTROLPLANE_TOKEN,'content-type':'application/json'},body:b||undefined}).then(async r=>console.log(JSON.stringify({status:r.status,body:await r.text()})));`;
function api(method, path, body) {
  const r = docker(['exec', CP, 'node', '-e', SCRIPT, method, path, body ? JSON.stringify(body) : '']);
  if (r.code !== 0) throw new Error(r.err.slice(0, 200));
  const p = JSON.parse(r.out);
  let json; try { json = JSON.parse(p.body); } catch { /* not json */ }
  return { status: p.status, json };
}
const psql = (db, sql) => {
  const r = docker(['exec', DB, 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atqc', sql]);
  if (r.code !== 0) throw new Error(r.err.slice(0, 200));
  return r.out;
};
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN; };
const ms = (n) => (Number.isFinite(n) ? n.toFixed(0) : '-');

async function timed(fn) {
  const t = performance.now();
  try { const r = await fn(); return { ms: performance.now() - t, status: r.status }; } catch (e) { return { ms: performance.now() - t, status: 0, error: String(e).slice(0, 80) }; }
}
// runs `total` requests with at most `concurrency` in flight
async function pool(total, concurrency, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => { while (next < total) { const i = next++; out.push(await timed(() => fn(i))); } }));
  return out;
}
function summarize(name, rs, okStatuses = [200]) {
  const ok = rs.filter((r) => okStatuses.includes(r.status));
  const errs = rs.length - ok.length;
  const kinds = [...new Set(rs.filter((r) => !okStatuses.includes(r.status)).map((r) => r.error ?? r.status))].join('/');
  return `| ${name} | ${rs.length} | ${ms(pct(ok.map((r) => r.ms), 50))} | ${ms(pct(ok.map((r) => r.ms), 95))} | ${ms(Math.max(...ok.map((r) => r.ms), 0))} | ${errs}${errs ? ` (${kinds})` : ''} |`;
}

const refs = [];
// the sampler starts inside the try below; the finally stops and awaits it on every path (a throw, not only success)
const samples = [];
let sampling = false;
let sampler;
try {
  for (const name of ['load-1', 'load-2']) {
    const r = api('POST', '/api/projects', { name, realtime: false, storage: true, functions: false });
    if (r.status !== 202) throw new Error(`create failed: ${JSON.stringify(r.json)}`);
    refs.push(r.json.ref);
  }
  for (const ref of refs) {
    for (let i = 0; i < 120 && api('GET', `/api/projects/${ref}`).json.status !== 'ACTIVE'; i++) await sleep(2000);
    if (api('GET', `/api/projects/${ref}`).json.status !== 'ACTIVE') throw new Error(`${ref} did not become ACTIVE`);
  }
  const [L1, L2] = refs.map((ref) => ({ ref, anon: api('GET', `/api/projects/${ref}/keys`).json.anon_key }));
  const host = (p) => `http://${p.ref}.localhost`;
  psql(`app_${L1.ref}`, "create table public.items as select g as id, md5(g::text) as v from generate_series(1,500) g; grant select on public.items to anon; notify pgrst, 'reload schema'");
  await sleep(1500);

  // connection sampler
  sampling = true;
  sampler = (async () => {
    while (sampling) {
      try { samples.push(psql('postgres', "select coalesce(string_agg(f || '=' || n, ','), '') || ',total=' || sum(n) from (select regexp_replace(usename, '_[a-z]{10}$', '') as f, count(*) as n from pg_stat_activity where backend_type='client backend' group by 1) x")); } catch { /* sampling is best effort */ }
      await sleep(250);
    }
  })();
  const idle = psql('postgres', "select count(*) from pg_stat_activity where backend_type='client backend'");

  const getItems = (p) => () => fetch(`${host(p)}/rest/v1/items?select=id,v&limit=20`, { headers: { apikey: p.anon, authorization: `Bearer ${p.anon}` } }).then(async (r) => { await r.arrayBuffer(); return r; });
  await pool(50, 10, getItems(L1)); // warm up
  const rows = [];
  const restAll = [];
  const l2Probe = [];
  for (let round = 0; round < 5; round++) {
    const probe = pool(20, 2, getItems({ ...L2, ref: L2.ref })); // L2 has no `items`: 404 is its fast, healthy answer; we only look at latency
    const rs = await pool(200, 200, getItems(L1));
    restAll.push(...rs);
    l2Probe.push(...(await probe));
  }
  rows.push(summarize('REST read, 200 concurrent x 5 rounds (L1)', restAll));
  rows.push(summarize('(L2 idle project, same time; 404 = no table)', l2Probe, [200, 404]));

  const users = Array.from({ length: 30 }, (_, i) => ({ email: `load-${Date.now()}-${i}@example.com`, password: 'Passw0rd!-load-test' }));
  const signup = await pool(30, 30, (i) => fetch(`${host(L1)}/auth/v1/signup`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: L1.anon }, body: JSON.stringify(users[i]) }).then(async (r) => { await r.arrayBuffer(); return r; }));
  rows.push(summarize('signup burst, 30 concurrent (L1)', signup));
  const login = await pool(30, 30, (i) => fetch(`${host(L1)}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: L1.anon }, body: JSON.stringify(users[i]) }).then(async (r) => { await r.arrayBuffer(); return r; }));
  rows.push(summarize('login burst, 30 concurrent (L1)', login));
  const login2 = await pool(30, 30, (i) => fetch(`${host(L1)}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: L1.anon }, body: JSON.stringify(users[i]) }).then(async (r) => { await r.arrayBuffer(); return r; }));
  rows.push(summarize('login burst again (warm)', login2));
  sampling = false;
  await sampler; // stopped before the samples are read below; the finally repeats this harmlessly
  if (process.argv.includes('--logs')) {
    const l = docker(['logs', '--tail', '400', `auth-${L1.ref}`]);
    const errs = (l.out + l.err).split('\n').filter((x) => /"level":"(error|fatal)"|"status":(500|4\d\d)/.test(x)).map((x) => x.replace(/"remote_addr":"[^"]*",?/, '').slice(0, 260));
    console.log(`auth log: ${errs.length} error-ish lines; first distinct:\n${[...new Set(errs)].slice(0, 4).join('\n')}`);
  }

  const parse = (s) => Object.fromEntries(s.split(',').filter(Boolean).map((kv) => kv.split('=')).map(([k, v]) => [k, Number(v)]));
  const peak = {};
  for (const s of samples) for (const [k, v] of Object.entries(parse(s))) peak[k] = Math.max(peak[k] ?? 0, v);
  const settled = psql('postgres', "select count(*) from pg_stat_activity where backend_type='client backend'");
  const maxConn = psql('postgres', 'show max_connections');
  console.log('| Scenario | Requests | p50 ms | p95 ms | max ms | Errors |\n|---|---|---|---|---|---|');
  for (const r of rows) console.log(r);
  console.log(`\nPostgres client connections: idle before ${idle}, peak during ${peak.total} (${Object.entries(peak).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${v}`).join(', ')}), settled after ${settled}; max_connections ${maxConn}`);
} finally {
  sampling = false;
  await sampler;
  for (const ref of refs) { try { api('DELETE', `/api/projects/${ref}`); } catch { /* best effort */ } }
}
