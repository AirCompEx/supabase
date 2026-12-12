// How the test scripts reach the running stack (plain Node, no dependencies). The control-plane API is called through `docker exec`
// into the controlplane container, so no secret is read or printed here.
import { execFileSync, spawnSync } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function docker(args, input) {
  const r = spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
export const containerOf = (service) =>
  execFileSync('docker', ['ps', '-q', '--filter', `label=com.docker.compose.service=${service}`, '--filter', 'label=com.docker.compose.project=multibase'], { encoding: 'utf8' }).trim().split('\n')[0];
export const nameOf = (id) => (id ? docker(['inspect', '-f', '{{.Name}}', id]).out.replace(/^\//, '') : '');

// container names survive a restart and a `compose down` + `up`, so each is looked up once
const names = {};
const named = (service) => (names[service] ||= nameOf(containerOf(service)));

const CP_SCRIPT = `
const [m, p, b, ct] = process.argv.slice(1);
fetch('http://127.0.0.1:8080' + p, { method: m, headers: { authorization: 'Bearer ' + process.env.CONTROLPLANE_TOKEN, 'content-type': ct || 'application/json' }, body: b || undefined })
  .then(async (r) => { console.log(JSON.stringify({ status: r.status, body: await r.text() })); });`;

// rawBody: a string sent as is with that content type (function source); otherwise body is JSON
export function api(method, path, body, rawType) {
  const r = docker(['exec', named('controlplane'), 'node', '-e', CP_SCRIPT, method, path, rawType ? body : body ? JSON.stringify(body) : '', rawType ?? '']);
  if (r.code !== 0) throw new Error(`api call failed: ${r.err.slice(0, 200)}`);
  const parsed = JSON.parse(r.out);
  let json;
  try { json = JSON.parse(parsed.body); } catch { json = undefined; }
  return { status: parsed.status, json };
}

// code run inside the controlplane container, so it can reach the control network (storage admin port, Caddy admin socket)
export function inCp(code) {
  const r = docker(['exec', named('controlplane'), 'node', '-e', code]);
  if (r.code !== 0) throw new Error(r.err.slice(0, 300));
  return r.out;
}

export function psql(db, sql) {
  const r = docker(['exec', named('db'), 'psql', '-U', 'supabase_admin', '-h', '127.0.0.1', '-d', db, '-Atqc', sql]);
  if (r.code !== 0) throw new Error(`psql: ${r.err.slice(0, 300)}`);
  return r.out;
}

export async function waitFor(label, fn, timeoutMs = 180_000, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export function must(cond, msg) { if (!cond) throw new Error(msg); }
export const eq = (got, want, what) => must(got === want, `${what}: expected ${want}, got ${got}`);

// One resumable (TUS) upload through the project's gateway. Storage's file backend keeps a <version>.json sidecar for these.
export async function tusUpload(ref, token, bucket, name, text) {
  const base = `http://${ref}.localhost`;
  const auth = { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' };
  const data = Buffer.from(text);
  const meta = Object.entries({ bucketName: bucket, objectName: name, contentType: 'text/plain' }).map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`).join(',');
  const made = await fetch(`${base}/storage/v1/upload/resumable`, { method: 'POST', headers: { ...auth, 'upload-length': String(data.length), 'upload-metadata': meta } });
  must(made.status === 201, `resumable create ${name}: ${made.status} ${(await made.text()).slice(0, 200)}`);
  const path = new URL(made.headers.get('location'), base).pathname;
  const sent = await fetch(`${base}${path.startsWith('/storage/v1') ? '' : '/storage/v1'}${path}`, { method: 'PATCH', headers: { ...auth, 'upload-offset': '0', 'content-type': 'application/offset+octet-stream' }, body: data });
  must(sent.status === 204, `resumable upload ${name}: ${sent.status} ${(await sent.text()).slice(0, 200)}`);
}
