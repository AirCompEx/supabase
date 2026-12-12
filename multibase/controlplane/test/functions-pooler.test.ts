import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FUNCTION_NAME_RE, FunctionsStore } from '../src/functions.js';
import { activeRoute } from '../src/caddy.js';
import { functionsSpec, specStamp } from '../src/containers.js';
import { loadConfig } from '../src/config.js';
import { newProjectSecrets } from '../src/crypto.js';

const ref = 'abcdefghij';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'mb-fn-'));
  dirs.push(dir);
  const main = join(dir, 'main-src.ts');
  writeFileSync(main, '// router');
  return { dir, s: new FunctionsStore(join(dir, 'data'), new URL(`file:///${main.replace(/\\/g, '/')}`)) };
}

describe('FunctionsStore', () => {
  it('writes the router and function sources, lists, replaces and removes them', async () => {
    const { dir, s } = store();
    await s.init(ref);
    expect(readFileSync(join(dir, 'data', ref, 'main', 'index.ts'), 'utf8')).toBe('// router');
    await s.put(ref, 'hello', 'Deno.serve(() => new Response("a"))');
    await s.put(ref, 'hello', 'Deno.serve(() => new Response("b"))');
    expect((await s.list(ref)).map((f) => f.name)).toEqual(['hello']);
    expect(readFileSync(join(dir, 'data', ref, 'hello', 'index.ts'), 'utf8')).toContain('"b"');
    expect(await s.remove(ref, 'hello')).toBe(true);
    expect(await s.remove(ref, 'hello')).toBe(false);
    expect(await s.listProjects()).toEqual([ref]);
    await s.removeProject(ref);
    expect(existsSync(join(dir, 'data', ref))).toBe(false);
  });

  it('init reports a changed router only when a router was already there and differs', async () => {
    const { dir, s } = store();
    expect(await s.init(ref)).toBe(false); // first write
    expect(await s.init(ref)).toBe(false); // identical
    writeFileSync(join(dir, 'data', ref, 'main', 'index.ts'), '// old router');
    expect(await s.init(ref)).toBe(true); // a running container still holds the old one
    expect(readFileSync(join(dir, 'data', ref, 'main', 'index.ts'), 'utf8')).toBe('// router');
  });

  it('refuses names and refs that could escape the project directory', async () => {
    const { s } = store();
    await expect(s.put(ref, '../x', 'a')).rejects.toThrow();
    await expect(s.put(ref, 'main', 'a')).rejects.toThrow();
    await expect(s.put('../..', 'x', 'a')).rejects.toThrow();
    expect(FUNCTION_NAME_RE.test('a/b')).toBe(false);
    expect(FUNCTION_NAME_RE.test('hello-world_2')).toBe(true);
  });

  it('refuses a source over the size cap', async () => {
    const { s } = store();
    await expect(s.put(ref, 'big', 'x'.repeat(600 * 1024))).rejects.toThrow(/over/);
  });
});

describe('functions container and route', () => {
  const env = { MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 't', STORAGE_ADMIN_KEY: 'k' };

  it('runs on multibase-apps as fn_<ref>, mounts only its own sub-directory, and never sees the superuser or pgbouncer password', () => {
    const cfg = loadConfig(env);
    const spec = functionsSpec(cfg, ref, newProjectSecrets());
    expect(spec.name).toBe(`functions-${ref}`);
    expect(spec.network).toBe('multibase-apps');
    expect(spec.volumeMounts).toEqual([{ volume: 'multibase_functions-data', subpath: ref, target: '/home/deno/functions' }]);
    const text = spec.env.join('\n');
    expect(text).toContain(`SUPABASE_DB_URL=postgres://fn_${ref}:`);
    expect(text).not.toContain('supabase_admin');
    expect(text).not.toContain('pgbouncer');
  });

  // host-gateway reached Caddy on Docker Desktop only: on a Linux engine it is the bridge address, where the loopback-published port is closed
  it('reaches its own project host through the gateway container on multibase-apps, not through the host', () => {
    const spec = functionsSpec(loadConfig(env), ref, newProjectSecrets());
    expect(spec.links).toEqual([`multibase-caddy-1:${ref}.localhost`]);
    expect(JSON.stringify(spec)).not.toContain('host-gateway');
    const other = functionsSpec(loadConfig({ ...env, GATEWAY_CONTAINER: 'other-caddy-1' }), ref, newProjectSecrets());
    expect(other.links).toEqual([`other-caddy-1:${ref}.localhost`]);
  });

  // the stamp decides what an upgrade recreates: auth and rest, which have no link, must keep theirs
  it('leaves the spec stamp of a container without links as it was', () => {
    const spec = { name: 'x', image: 'i', env: ['A=1'], labels: {}, network: 'n', memoryBytes: 1 };
    expect(specStamp(spec)).toBe(createHash('sha256').update(JSON.stringify(['i', ['A=1'], null, null, null, 1, 'n'])).digest('hex').slice(0, 16));
  });

  it('routes /functions/v1 only when enabled, and every project route carries the CORS handler and a preflight answer', () => {
    const base = { ref, host: `${ref}.localhost`, storage: false, realtime: false };
    expect(JSON.stringify(activeRoute({ ...base, functions: false }))).not.toContain('functions-');
    const text = JSON.stringify(activeRoute({ ...base, functions: true }));
    expect(text).toContain(`functions-${ref}:9000`);
    expect(text).toContain('Access-Control-Allow-Origin');
    expect(text).toContain('{http.request.header.Access-Control-Request-Headers}');
    expect(text).toContain('"status_code":204');
  });
});
