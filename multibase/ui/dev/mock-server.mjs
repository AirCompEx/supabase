// Dev-only mock of the control-plane API. Node built-ins only. Not part of the product.
// Usage: node ui/dev/mock-server.mjs [port]   (default 4173, bound to 127.0.0.1)
// Name a project with "fail" in it to see FAILED; POST /__mock/shutdown stops the server.
// Realtime is refused on create (422) unless MOCK_REALTIME=1, as on a stack with REALTIME_ENABLED=0.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] ?? process.env.PORT ?? 4173);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const LATENCY_MS = 150;
// Like the real stack, where shared Realtime is off unless REALTIME_ENABLED=1: a create asking for it is refused with 422.
// MOCK_REALTIME=1 pretends Realtime is running.
const REALTIME_ENABLED = process.env.MOCK_REALTIME === '1';

const ref = () => Array.from(randomBytes(10), (b) => String.fromCharCode(97 + (b % 26))).join('');
const iso = (offsetMs = 0) => new Date(Date.now() - offsetMs).toISOString();
const projects = new Map();
const keys = new Map();

function add({ name, status = 'ACTIVE', realtime = 'shared', storage = 'shared', functions = 'off', age = 0 }) {
  const r = ref();
  const p = { ref: r, name, status, realtime, storage, functions, pooler: 'shared', created_at: iso(age), updated_at: iso(age), url: `http://${r}.localhost` };
  projects.set(r, p);
  keys.set(r, { anon_key: `mock-anon.${randomBytes(18).toString('base64url')}`, service_role_key: `mock-service-role.${randomBytes(18).toString('base64url')}` });
  return p;
}
add({ name: 'Shop backend', age: 86400000 * 9, functions: 'dedicated' });
add({ name: 'Notes app', status: 'PAUSED', age: 86400000 * 3, realtime: 'off' });
add({ name: 'Internal <b>tools</b> & "quotes"', age: 86400000, storage: 'off' });

const setStatus = (p, status, after, next) => {
  p.status = status;
  p.updated_at = iso();
  if (after) setTimeout(() => { if (projects.has(p.ref)) { p.status = next; p.updated_at = iso(); } }, after);
};

const json = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data === undefined ? '' : JSON.stringify(data));
};
const readBody = (req) => new Promise((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { ok(null); } }); });

async function api(req, res, path) {
  await new Promise((r) => setTimeout(r, LATENCY_MS));
  const m = req.method;
  const parts = path.split('/').filter(Boolean); // ['projects', ref, sub, id]
  if (parts[0] !== 'projects') return json(res, 404, { error: 'Not found' });
  if (parts.length === 1) {
    if (m === 'GET') return json(res, 200, [...projects.values()]);
    if (m === 'POST') {
      const b = await readBody(req);
      if (!b || typeof b.name !== 'string' || !b.name.trim()) return json(res, 400, { error: 'name is required' });
      if (b.realtime && !REALTIME_ENABLED) return json(res, 422, { error: 'realtime is not running in this stack (REALTIME_ENABLED=0)', code: 'unsupported' });
      const p = add({
        name: b.name.trim(), status: 'CREATING',
        realtime: b.realtime ? 'shared' : 'off', storage: b.storage ? 'shared' : 'off', functions: b.functions ? 'dedicated' : 'off',
      });
      setTimeout(() => { if (projects.has(p.ref)) { p.status = /fail/i.test(p.name) ? 'FAILED' : 'ACTIVE'; p.updated_at = iso(); } }, 3000);
      return json(res, 202, p);
    }
    return json(res, 405, { error: 'Method not allowed' });
  }
  const p = projects.get(parts[1]);
  if (!p) return json(res, 404, { error: `Project ${parts[1]} not found` });
  const sub = parts[2];
  if (!sub) {
    if (m === 'GET') return json(res, 200, p);
    if (m === 'DELETE') {
      setStatus(p, 'DELETING');
      setTimeout(() => projects.delete(p.ref), 2500);
      return json(res, 202, p);
    }
  }
  if (sub === 'pause' && m === 'POST') {
    if (p.status !== 'ACTIVE') return json(res, 409, { error: `Cannot pause a project that is ${p.status}` });
    setStatus(p, 'PAUSING', 2000, 'PAUSED');
    return json(res, 202, p);
  }
  if (sub === 'resume' && m === 'POST') {
    if (p.status !== 'PAUSED') return json(res, 409, { error: `Cannot resume a project that is ${p.status}` });
    setStatus(p, 'RESUMING', 2000, 'ACTIVE');
    return json(res, 202, p);
  }
  if (sub === 'health' && m === 'GET') {
    const on = (flag) => flag !== 'off';
    const svc = (enabled, ok, detail) => ({ enabled, ok: enabled ? ok : null, detail });
    return json(res, 200, {
      ref: p.ref, ok: true,
      services: {
        database: svc(true, true, 'select 1 ok'),
        auth: svc(true, true, 'GET /health 200'),
        rest: svc(true, true, 'ready'),
        realtime: svc(on(p.realtime), true, on(p.realtime) ? 'tenant healthy' : 'not enabled'),
        storage: svc(on(p.storage), p.name.includes('tools') ? false : true, on(p.storage) ? 'GET /status 200' : 'not enabled'),
        functions: svc(on(p.functions), true, on(p.functions) ? `functions-${p.ref} running` : 'not enabled'),
      },
    });
  }
  if (sub === 'keys' && m === 'GET') return json(res, 200, keys.get(p.ref));
  if (sub === 'users' && parts[3] && m === 'DELETE') {
    if (parts[3] === 'missing') return json(res, 404, { error: 'User not found' });
    return json(res, 204);
  }
  return json(res, 404, { error: 'Not found' });
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'POST' && url.pathname === '/__mock/shutdown') { json(res, 200, { ok: true }); return setImmediate(() => process.exit(0)); }
  if (url.pathname.startsWith('/api/')) return api(req, res, url.pathname.slice(4)).catch(() => json(res, 500, { error: 'mock failure' }));
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = normalize(join(ROOT, rel));
  if (!file.startsWith(ROOT + sep) || file.startsWith(join(ROOT, 'dev') + sep)) { res.writeHead(404); return res.end('Not found'); }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, '127.0.0.1', () => console.log(`mock dashboard on http://127.0.0.1:${PORT}/`));
