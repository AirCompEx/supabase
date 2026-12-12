import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { containersFor, functionsName, SPEC_LABEL, specStamp } from '../src/containers.js';
import { newProjectSecrets, type ProjectSecrets } from '../src/crypto.js';
import { ConflictError, Provisioner } from '../src/provision.js';
import { Registry, type ProjectRow, type Status } from '../src/registry.js';
import { reconcile } from '../src/reconcile.js';
import { buildServer } from '../src/server.js';

const ref = 'abcdefghij';
const env = { MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' };
const cfg = loadConfig(env);
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

function fakeRegistry(status: Status, secrets: ProjectSecrets = newProjectSecrets()) {
  const row = { ref, name: 'n', status, realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date() } as ProjectRow;
  const setStatus = vi.fn(async (_r: string, s: Status) => {
    await tick(); // a real UPDATE yields: this is what let two callers pass the same check
    row.status = s;
  });
  return { row, setStatus, registry: { get: async () => ({ ...row }), setStatus, secretsOf: () => secrets } as unknown as Registry };
}

describe('pause / resume / delete are check-and-set under the project transition lock', () => {
  it('two concurrent pause calls: exactly one passes, the other gets a conflict', async () => {
    const { registry, setStatus } = fakeRegistry('ACTIVE');
    const p = new Provisioner({ cfg, registry } as never);
    const run = vi.spyOn(p, 'runPause').mockResolvedValue(undefined);
    const results = await Promise.allSettled([p.pause(ref), p.pause(ref)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictError);
    await tick(20);
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('two concurrent resume calls: exactly one passes', async () => {
    const { registry, setStatus } = fakeRegistry('PAUSED');
    const p = new Provisioner({ cfg, registry } as never);
    const run = vi.spyOn(p, 'runResume').mockResolvedValue(undefined);
    const results = await Promise.allSettled([p.resume(ref), p.resume(ref), p.resume(ref)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await tick(20);
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('pause racing delete: whichever comes second sees the first one\'s status', async () => {
    const { registry, row } = fakeRegistry('ACTIVE');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'runPause').mockResolvedValue(undefined);
    vi.spyOn(p, 'runDelete').mockResolvedValue(undefined);
    const [del, pause] = await Promise.allSettled([p.delete(ref), p.pause(ref)]);
    expect(del.status).toBe('fulfilled');
    expect(pause.status).toBe('rejected');
    expect(row.status).toBe('DELETING');
  });

  it('two concurrent deletes set DELETING and run the sequence once', async () => {
    const { registry, setStatus } = fakeRegistry('ACTIVE');
    const p = new Provisioner({ cfg, registry } as never);
    const run = vi.spyOn(p, 'runDelete').mockImplementation(() => tick(30));
    await Promise.all([p.delete(ref), p.delete(ref)]);
    await tick(60);
    expect(setStatus).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await p.delete(ref); // a later call (after a failed purge, say) runs the sequence again
    await tick(60);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('refuses at once while a long create holds the project lock', async () => {
    const { registry } = fakeRegistry('CREATING');
    const p = new Provisioner({ cfg, registry } as never);
    // the "create" holds the lock until the test releases it: if pause() waited for the lock it would never settle (the test would time out)
    let release!: () => void;
    const created = p.locked(ref, () => new Promise<void>((r) => (release = r)));
    await expect(p.pause(ref)).rejects.toBeInstanceOf(ConflictError);
    release();
    await created;
  });
});

describe('dash_<ref> for existing projects', () => {
  it('ensureDatabase creates or alters the role, grants postgres with INHERIT and SET, copies its settings, grants CONNECT', async () => {
    const secrets = newProjectSecrets();
    const statements: string[] = [];
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      statements.push(sql);
      if (sql.includes('FROM pg_database WHERE datname')) return { rows: [{}], rowCount: 1 };
      if (sql.includes('pg_db_role_setting') && sql.includes("d.datname = 'postgres'")) return { rows: [], rowCount: 0 };
      if (sql.includes('pg_db_role_setting')) return { rows: args?.[0] === 'postgres' ? [{ s: 'search_path="$user", public, extensions' }] : [], rowCount: 0 };
      if (sql.includes('FROM pg_roles')) return { rows: [], rowCount: 0 }; // roles do not exist yet: the upgrade case
      return { rows: [], rowCount: 0 };
    });
    const inDb: string[] = [];
    // the in-database session answers the schema lookup the way the template database does
    const asAdmin = async (_db: string, fn: (c: { query: (s: string, a?: unknown[]) => Promise<{ rows: { nspname: string }[] }> }) => Promise<unknown>) =>
      fn({ query: async (s) => (inDb.push(s), { rows: s.includes('FROM pg_catalog.pg_namespace') ? ['public', 'auth', 'storage', 'extensions', 'realtime'].map((nspname) => ({ nspname })) : [] }) });
    const p = new Provisioner({ cfg, db: { admin: { query }, asAdmin } } as never);
    await p.ensureDatabase({ ref, storage: 'off', realtime: 'off', functions: 'off', pooler: 'off' } as ProjectRow, secrets);
    expect(statements.some((s) => s.startsWith(`CREATE ROLE "dash_${ref}" LOGIN CONNECTION LIMIT`) && s.includes(secrets.passwords.dash))).toBe(true);
    expect(statements).toContain(`GRANT "postgres" TO "dash_${ref}" WITH INHERIT TRUE, SET TRUE`);
    expect(statements).toContain(`ALTER ROLE "dash_${ref}" SET search_path TO "$user", public, extensions`);
    expect(statements).toContain(`GRANT CONNECT ON DATABASE "app_${ref}" TO "dash_${ref}"`);
    // the stock image gives postgres only USAGE on public: the dashboard role gets CREATE and the stock default privileges
    expect(inDb).toContain(`GRANT CREATE ON SCHEMA public TO "dash_${ref}"`);
    expect(inDb).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE "dash_${ref}" IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role`);
    expect(inDb.some((s) => s.includes('pool_'))).toBe(false); // no pooler on this project
    // Studio's reads come from grants to dash_<ref> in this database, not from pg_read_all_data (revoked from postgres cluster-wide)
    expect(inDb).toContain(`GRANT SELECT ON ALL TABLES IN SCHEMA "auth" TO "dash_${ref}"`);
    expect(inDb).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE "auth_${ref}" IN SCHEMA "auth" GRANT SELECT ON TABLES TO "dash_${ref}"`);
    expect([...statements, ...inDb].some((s) => /pg_read_all_data/.test(s))).toBe(false);
    expect(statements.some((s) => /ON SCHEMA|ALL TABLES/.test(s))).toBe(false); // nothing cluster-wide: the read grants run in the project database only
  });

  it('a registry row sealed before dash_ existed gets a dash password, and keeps the pool one', async () => {
    const old = newProjectSecrets();
    const stripped = { ...old, passwords: { ...old.passwords, dash: undefined } } as unknown as ProjectSecrets;
    const keys = new Map([[1, Buffer.alloc(32, 7)]]);
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const registry = new Registry({ registry: { query } } as never, keys, 1);
    vi.spyOn(registry, 'secretsOf').mockReturnValue(stripped);
    const filled = await registry.backfillSecrets({ ref } as ProjectRow);
    expect(filled.passwords.dash).toMatch(/^[0-9a-f]{48}$/);
    expect(filled.passwords.pool).toBe(old.passwords.pool);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('startup reconcile makes a PAUSED project without a pooler get the role too, and a dash_ role of a deleted project is reported as an orphan', async () => {
    const secrets = newProjectSecrets();
    const ensureDatabase = vi.fn(async () => undefined);
    const removeOrphan = vi.fn(async () => undefined);
    const paused = { ref, status: 'PAUSED', pooler: 'off' } as ProjectRow;
    const p = {
      deps: {
        cfg: { prune: false, domain: 'localhost', realtimeEnabled: false },
        registry: { list: async () => [paused], get: async (r: string) => (r === ref ? paused : undefined), backfillSecrets: async () => secrets },
        db: { admin: { query: async (sql: string) => (sql.includes('FROM pg_roles') ? { rows: [{ rolname: 'dash_zzzzzzzzzz' }], rowCount: 1 } : { rows: [], rowCount: 0 }) } },
        docker: { listProjectContainers: async () => [] },
        caddy: { routeIds: async () => [`proj-${ref}`] },
        storage: { available: async () => false },
        pooler: { enabled: false },
        functionsStore: { listProjects: async () => [] },
        storageFiles: { listProjects: async () => [] },
      },
      locked: <T>(_r: string, fn: () => Promise<T>) => fn(),
      ensureDatabase,
      stopRuntime: async () => undefined,
      removeOrphan,
    } as unknown as Provisioner;
    await reconcile(p);
    expect(ensureDatabase).toHaveBeenCalledWith(paused, secrets);
    // MULTIBASE_RECONCILE_PRUNE is off: the orphan role is found, its runtime goes, its data is left (B3)
    expect(removeOrphan).toHaveBeenCalledWith('zzzzzzzzzz', { purgeData: false });
  });
});

describe('Edge Functions router in the container spec stamp', () => {
  function setup(runningStampHash: string, routerHash: string) {
    const secrets = newProjectSecrets();
    const labelOf = vi.fn(async (name: string) => {
      const specs = containersFor(cfg, ref, secrets, true, name === functionsName(ref) ? runningStampHash : routerHash);
      return specStamp(specs.find((s) => s.name === name)!);
    });
    const remove = vi.fn(async () => undefined);
    const create = vi.fn(async () => undefined);
    const docker = { ensureImage: async () => undefined, labelOf, remove, exists: async () => true, create, start: async () => undefined };
    const functionsStore = { init: vi.fn(async () => false), routerHash: async () => routerHash };
    const p = new Provisioner({ cfg, docker, functionsStore } as never);
    return { p, secrets, remove, labelOf, functionsStore };
  }
  const row = { ref, functions: 'dedicated' } as ProjectRow;

  it('file already rewritten (init says nothing changed) but the container was stamped with the old router: recreated, and only it', async () => {
    const { p, secrets, remove, functionsStore } = setup('old-router-hash', 'new-router-hash');
    await p.ensureContainers(row, secrets);
    expect(functionsStore.init).toHaveBeenCalledWith(ref);
    expect(remove.mock.calls).toEqual([[functionsName(ref)]]);
  });

  it('same router hash: nothing is touched', async () => {
    const { p, secrets, remove } = setup('same', 'same');
    await p.ensureContainers(row, secrets);
    expect(remove).not.toHaveBeenCalled();
  });

  it('the label compared is the spec stamp label, and the router hash is part of the stamp', () => {
    expect(SPEC_LABEL).toBe('multibase.spec');
    const secrets = newProjectSecrets();
    const stamp = (h: string) => specStamp(containersFor(cfg, ref, secrets, true, h).find((s) => s.name === functionsName(ref))!);
    expect(stamp('a')).not.toBe(stamp('b'));
    expect(stamp('a')).toBe(stamp('a'));
  });
});

describe('GET /api/projects/:ref/connection and /keys', () => {
  async function server(status: Status, secrets: ProjectSecrets = newProjectSecrets()) {
    const row = { ref, name: 'n', status, realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date() } as ProjectRow;
    const p = {
      deps: { cfg, registry: { secretsOf: () => secrets, list: async () => [row] }, health: {} },
      require: async (r: string) => {
        if (r !== ref) throw new (await import('../src/provision.js')).NotFoundError(`project ${r} not found`);
        return row;
      },
    } as unknown as Provisioner;
    return { app: await buildServer(p), secrets };
  }
  const auth = { authorization: 'Bearer tok' };

  it('returns the dash_ connection string with the password URL-encoded, for an ACTIVE project', async () => {
    const secrets = newProjectSecrets();
    secrets.passwords.dash = 'p@ss/w:rd#1';
    const { app } = await server('ACTIVE', secrets);
    const res = await app.inject({ method: 'GET', url: `/api/projects/${ref}/connection`, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ connection_string: `postgresql://dash_${ref}:p%40ss%2Fw%3Ard%231@db:5432/app_${ref}` });
  });

  it('404 for an unknown ref, 409 unless ACTIVE, 401 without the token, 503 while the role password is missing', async () => {
    const { app } = await server('ACTIVE');
    expect((await app.inject({ method: 'GET', url: '/api/projects/zzzzzzzzzz/connection', headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${ref}/connection` })).statusCode).toBe(401);
    for (const s of ['CREATING', 'PAUSED', 'PAUSING', 'RESUMING', 'DELETING', 'FAILED'] as const) {
      const { app: a } = await server(s);
      expect((await a.inject({ method: 'GET', url: `/api/projects/${ref}/connection`, headers: auth })).statusCode).toBe(409);
    }
    const bare = newProjectSecrets();
    (bare.passwords as { dash?: string }).dash = undefined;
    const { app: noRole } = await server('ACTIVE', bare);
    expect((await noRole.inject({ method: 'GET', url: `/api/projects/${ref}/connection`, headers: auth })).statusCode).toBe(503);
  });

  it('keys carries jwt_secret next to the two API keys', async () => {
    const { app, secrets } = await server('ACTIVE');
    const body = (await app.inject({ method: 'GET', url: `/api/projects/${ref}/keys`, headers: auth })).json();
    expect(body).toMatchObject({ anon_key: secrets.anon_key, service_role_key: secrets.service_role_key, jwt_secret: secrets.jwt_secret });
  });
});
