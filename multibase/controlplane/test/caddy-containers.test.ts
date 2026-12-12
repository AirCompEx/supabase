import { describe, expect, it } from 'vitest';
import { activeRoute, pausedRoute } from '../src/caddy.js';
import { loadConfig } from '../src/config.js';
import { projectContainers } from '../src/containers.js';
import { newProjectSecrets } from '../src/crypto.js';

const env = {
  DB_SUPERUSER_PASSWORD: 'SUPERUSER-PW-MARKER',
  PGBOUNCER_PASSWORD: 'PGBOUNCER-PW-MARKER',
  MULTIBASE_CP_PASSWORD: 'CP-PW-MARKER',
  MULTIBASE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
  CONTROLPLANE_TOKEN: 'TOKEN-MARKER',
  STORAGE_ADMIN_KEY: 'STORAGE-ADMIN-MARKER',
};
const cfg = loadConfig(env);
const ref = 'abcdefghij';

describe('per-project containers', () => {
  const specs = projectContainers(cfg, ref, newProjectSecrets());

  it('are labelled, on multibase-apps only, and memory-limited', () => {
    for (const s of specs) {
      expect(s.labels['multibase.project']).toBe(ref);
      expect(s.network).toBe('multibase-apps');
      expect(s.memoryBytes).toBe(128 * 1024 * 1024);
    }
    expect(specs.map((s) => s.name)).toEqual([`auth-${ref}`, `rest-${ref}`]);
  });

  it('never carry the superuser, pgbouncer, control-plane or storage-admin secrets', () => {
    const all = specs.flatMap((s) => s.env).join('\n');
    for (const marker of Object.values(env).slice(0, 3)) expect(all).not.toContain(marker);
    expect(all).not.toContain('TOKEN-MARKER');
    expect(all).not.toContain('STORAGE-ADMIN-MARKER');
  });

  it('connect as the project roles to the project database', () => {
    const [auth, rest] = specs;
    expect(auth!.env.find((e) => e.startsWith('GOTRUE_DB_DATABASE_URL='))).toContain(`auth_${ref}:`);
    expect(auth!.env.find((e) => e.startsWith('GOTRUE_DB_DATABASE_URL='))).toContain(`@db:5432/app_${ref}`);
    expect(rest!.env.find((e) => e.startsWith('PGRST_DB_URI='))).toContain(`pgrst_${ref}:`);
    expect(auth!.env).toContain(`API_EXTERNAL_URL=http://${ref}.localhost/auth/v1`);
  });
});

describe('caddy routes (spec 5.4)', () => {
  const host = `${ref}.localhost`;

  it('carries an @id per project and strips the /auth/v1 and /rest/v1 prefixes', () => {
    const route = activeRoute({ ref, host, storage: false, realtime: false, functions: false });
    expect(route['@id']).toBe(`proj-${ref}`);
    const text = JSON.stringify(route);
    expect(text).toContain(`auth-${ref}:9999`);
    expect(text).toContain(`rest-${ref}:3000`);
    expect(text).toContain('"strip_path_prefix":"/auth/v1"');
    expect(text).not.toContain('storage:5000');
    expect(text).not.toContain('realtime:4000');
  });

  it('adds storage with X-Forwarded-Host taken from the matched host, and realtime only when enabled', () => {
    const text = JSON.stringify(activeRoute({ ref, host, storage: true, realtime: true, functions: true }));
    expect(text).toContain('storage:5000');
    expect(text).toContain('"X-Forwarded-Host":["{http.request.host}"]');
    expect(text).toContain('realtime:4000');
    expect(text).toContain('/socket/');
  });

  it('answers 503 for a paused project, keeping the same @id', () => {
    const route = pausedRoute(ref, host);
    expect(route['@id']).toBe(`proj-${ref}`);
    expect(JSON.stringify(route)).toContain('"status_code":503');
  });

  it('gives a paused project the same CORS headers and preflight answer as an active one', () => {
    const active = activeRoute({ ref, host, storage: false, realtime: false, functions: false }) as unknown as { handle: Record<string, unknown>[] };
    const paused = pausedRoute(ref, host) as unknown as { handle: { handler: string; routes?: { match?: unknown[]; handle: Record<string, unknown>[] }[] }[] };
    expect(paused.handle[0]).toEqual(active.handle[0]); // the deferred Access-Control-Allow-Origin / Expose-Headers handler, identical
    const sub = paused.handle[1]!;
    expect(sub.handler).toBe('subroute');
    const [preflight, fallback] = sub.routes!;
    expect(preflight!.match).toEqual([{ method: ['OPTIONS'], header: { 'Access-Control-Request-Method': ['*'] } }]);
    expect(preflight!.handle[0]).toMatchObject({ status_code: 204, headers: { 'Access-Control-Allow-Origin': ['*'], 'Access-Control-Max-Age': ['86400'] } });
    expect(fallback!.handle[0]).toMatchObject({ status_code: 503, headers: { 'Retry-After': ['30'] }, body: 'project paused' });
    expect(pausedRoute(ref, host)).toMatchObject({ terminal: true, match: [{ host: [host] }] });
  });
});

describe('config', () => {
  it('fails closed without a master key or token', () => {
    expect(() => loadConfig({ ...env, MULTIBASE_MASTER_KEY: '' })).toThrow(/MULTIBASE_MASTER_KEY/);
    expect(() => loadConfig({ ...env, CONTROLPLANE_TOKEN: '' })).toThrow(/CONTROLPLANE_TOKEN/);
    expect(() => loadConfig({ ...env, MULTIBASE_MASTER_KEY: Buffer.alloc(8).toString('base64') })).toThrow(/32 bytes/);
  });
});
