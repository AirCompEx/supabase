import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The real StorageAdmin on a scripted Storage: what matters is what teardown does when the tenant lookup is indeterminate.
const calls: string[] = [];
let answer: (method: string, path: string) => { status: number; body: string };
vi.mock('../src/http.js', async (orig) => ({
  ...(await orig<typeof import('../src/http.js')>()),
  httpCall: vi.fn(async (o: { method?: string; path: string; port?: number }) => {
    const method = o.method ?? 'GET';
    calls.push(`${method} ${o.port ?? ''} ${o.path}`);
    return answer(method, o.path);
  }),
}));

const { StorageAdmin } = await import('../src/storage.js');
const { Provisioner } = await import('../src/provision.js');
const { loadConfig } = await import('../src/config.js');
const { newProjectSecrets } = await import('../src/crypto.js');
const { recoverStuck } = await import('../src/reconcile.js');
const { StorageFiles } = await import('../src/storage-files.js');

const ref = 'abcdefghij';
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent', REALTIME_ENABLED: '1', REALTIME_API_JWT_SECRET: 'r' });
const secrets = newProjectSecrets();
const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });

function setup() {
  const sql: string[] = [];
  const removed: string[] = [];
  const row = { ref, name: 'n', status: 'DELETING', realtime: 'off', storage: 'shared', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), updated_at: new Date(0) };
  const moves: string[] = [];
  const swept: string[] = [];
  const database = { exists: true };
  const files: string[] = [];
  // the tenants Storage's own metadata database holds (what is left to remove when its API is down)
  const recorded = new Set<string>();
  const deps = {
    cfg,
    registry: {
      get: async () => row,
      secretsOf: () => secrets,
      remove: async (r: string) => void removed.push(r),
      list: async () => [{ ...row, updated_at: new Date(0) }],
      setStatus: async (_r: string, to: string) => void (row.status = to),
      setStatusIf: async (_r: string, from: string, to: string) => {
        if (row.status !== from) return false;
        row.status = to;
        moves.push(`${from}->${to}`);
        return true;
      },
    },
    caddy: { removeRoute: async () => undefined },
    docker: { remove: async () => undefined },
    functionsStore: { removeProject: async () => undefined },
    storageFiles: { removeProject: async (r: string) => void files.push(r) },
    storage: new StorageAdmin('k', 'localhost'),
    realtime: { available: async () => true, deleteTenant: async (r: string) => void swept.push(`realtime ${r}`) },
    pooler: { enabled: true, available: async () => true, deleteTenant: async (r: string) => void swept.push(`pooler ${r}`) },
    db: {
      asAdmin: async (database: string, fn: (c: { query: (s: string, a?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
        fn({
          query: async (s, a) => {
            if (database !== 'multibase_storage') throw new Error(`unexpected superuser session on ${database}`);
            if (s.includes('to_regclass')) return { rows: [{ ok: true }], rowCount: 1 };
            return { rows: [], rowCount: recorded.has(String(a?.[0])) ? 1 : 0 };
          },
        }),
      // the project database, as stor_<ref>: no multipart upload tables in these cases
      withClient: async (_u: string, _p: string, _d: string, fn: (c: { query: () => Promise<unknown> }) => Promise<unknown>) => fn({ query: async () => ({ rows: [{ ok: false }], rowCount: 1 }) }),
      admin: {
        query: async (s: string) => {
          // the existence probe changes nothing, so it is not recorded with the statements that do
          if (s.startsWith('SELECT 1 FROM pg_database')) return { rows: [], rowCount: database.exists ? 1 : 0 };
          sql.push(s);
          return { rows: [], rowCount: 0 };
        },
      },
    },
  };
  return { p: new Provisioner(deps as never), deps, sql, removed, moves, swept, row, database, files, recorded };
}

beforeEach(() => {
  calls.length = 0;
});

describe('data rights: an indeterminate Storage tenant lookup never lets teardown drop the database', () => {
  it('500 on the lookup, then a Storage that would accept the tenant DELETE: no tenant DELETE, no DROP DATABASE, row not removed (stays DELETING)', async () => {
    answer = (m, p) => {
      if (m === 'GET' && p === `/tenants/${ref}`) return json(500, { error: 'boom' });
      if (m === 'GET' && p === '/status') return json(200, {});
      if (m === 'DELETE' && p === `/tenants/${ref}`) return json(200, {}); // the follow-up that used to succeed and orphan the files
      return json(500, {});
    };
    const t = setup();
    await expect(t.p.runDelete(ref)).rejects.toThrow(/storage tenant lookup/);
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect(calls.some((c) => c.includes('/bucket'))).toBe(false);
    expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(false);
    expect(t.removed).toEqual([]);
  });

  it('a lookup that works on the retry completes the delete: buckets purged first, then the tenant, then the database', async () => {
    let lookups = 0;
    answer = (m, p) => {
      if (m === 'GET' && p === `/tenants/${ref}`) return ++lookups === 1 ? json(500, {}) : json(200, { id: ref });
      if (m === 'GET' && p === '/status') return json(200, {});
      if (m === 'GET' && p === '/bucket') return json(200, [{ id: 'docs' }]);
      return json(200, {});
    };
    const t = setup();
    await expect(t.p.runDelete(ref)).rejects.toThrow();
    await t.p.runDelete(ref);
    const order = calls.filter((c) => /bucket|DELETE \d+ \/tenants/.test(c));
    expect(order).toEqual(['GET 5000 /bucket', 'POST 5000 /bucket/docs/empty', 'DELETE 5000 /bucket/docs', `DELETE 5001 /tenants/${ref}`]);
    expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
    expect(t.removed).toEqual([ref]);
  });

  // B2: the route and the Storage tenant are live while a create runs, so its rollback purges objects too
  describe('rollback of a failed create purges Storage objects, best effort', () => {
    const failCreate = (t: ReturnType<typeof setup>) => {
      t.row.status = 'CREATING'; // a create in flight (the rollback is skipped when a delete was accepted meanwhile)
      vi.spyOn(t.p, 'ensureRuntime').mockRejectedValue(new Error('boom'));
      return t.p.runCreate(ref);
    };

    it('tenant exists: buckets are emptied and deleted, then the tenant, then the database; the row ends FAILED', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = (m, p) => {
        if (m === 'GET' && p === `/tenants/${ref}`) return json(200, { id: ref });
        if (m === 'GET' && p === '/status') return json(200, {});
        if (m === 'GET' && p === '/bucket') return json(200, [{ id: 'docs' }]);
        return json(200, {});
      };
      const t = setup();
      await failCreate(t);
      expect(calls.filter((c) => /bucket|DELETE \d+ \/tenants/.test(c))).toEqual(['GET 5000 /bucket', 'POST 5000 /bucket/docs/empty', 'DELETE 5000 /bucket/docs', `DELETE 5001 /tenants/${ref}`]);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
      expect(t.moves).toEqual(['CREATING->FAILED']);
      vi.restoreAllMocks();
    });

    it('no tenant yet (empty 404): nothing to purge, the rest of the teardown runs', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? { status: 404, body: '' } : json(200, {}));
      const t = setup();
      await failCreate(t);
      expect(calls.some((c) => c.includes('/bucket'))).toBe(false);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
      expect(t.moves).toEqual(['CREATING->FAILED']);
      vi.restoreAllMocks();
    });

    // without a confirmed purge the tenant and database are the only way to reach the files later, whenever a DELETE shows up
    const failures = [
      ['the purge fails', '/bucket', 'bucket'],
      ['the tenant lookup fails', `/tenants/${ref}`, 'storage tenant lookup'],
      ['Storage is unavailable', '/status', 'storage service unavailable'],
    ] as const;
    const moments = ['no DELETE during the rollback', 'a DELETE accepted during the failing call', 'a DELETE accepted right after the failure'] as const;

    describe.each(failures)('%s', (_what, failing, reason) => {
      it.each(moments)('%s: tenant and database are kept; a later delete purges, then removes everything', async (moment) => {
        const t = setup();
        t.row.realtime = 'shared';
        t.row.pooler = 'shared';
        const err = vi.spyOn(console, 'error').mockImplementation((msg) => {
          if (moment === 'a DELETE accepted right after the failure' && String(msg).includes('[LOUD]')) t.row.status = 'DELETING';
        });
        let broken = true;
        answer = (m, p) => {
          if (broken && m === 'GET' && p === failing) {
            if (moment === 'a DELETE accepted during the failing call') t.row.status = 'DELETING';
            return json(500, {});
          }
          if (m === 'GET' && p === '/bucket') return json(200, [{ id: 'docs' }]);
          return m === 'GET' && p === `/tenants/${ref}` ? json(200, { id: ref }) : json(200, {});
        };
        await failCreate(t);

        const loud = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('[LOUD]'));
        expect(loud).toHaveLength(1);
        expect(loud[0]).toContain(reason);
        expect(loud[0]).toContain('keeping the Storage tenant and database');
        expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
        expect(t.swept).toEqual([]);
        expect(t.sql).toEqual([]);
        expect(t.files).toEqual([]);
        expect(t.row.status).toBe(moment === 'no DELETE during the rollback' ? 'FAILED' : 'DELETING');

        broken = false;
        calls.length = 0;
        t.row.status = 'DELETING';
        await t.p.runDelete(ref);
        expect(calls.filter((c) => /bucket|DELETE \d+ \/tenants/.test(c))).toEqual(['GET 5000 /bucket', 'POST 5000 /bucket/docs/empty', 'DELETE 5000 /bucket/docs', `DELETE 5001 /tenants/${ref}`]);
        expect(t.swept).toEqual([`realtime ${ref}`, `pooler ${ref}`]);
        expect(t.files).toEqual([ref]);
        expect(t.sql.some((q) => /DROP DATABASE/.test(q))).toBe(true);
        expect(t.removed).toEqual([ref]);
        vi.restoreAllMocks();
      });
    });

    it('a DELETE (purgeObjects without bestEffort) still stops on the same failure', async () => {
      answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? json(500, {}) : json(200, {}));
      const t = setup();
      await expect(t.p.runDelete(ref)).rejects.toThrow(/storage tenant lookup/);
    });
  });

  // a FAILED project whose rollback already removed everything is torn down again at every control-plane start
  describe('a project with no database left keeps nothing, so nothing says it does', () => {
    const outages = [
      ['Storage is unavailable', '/status'],
      ['the tenant lookup fails', `/tenants/${ref}`],
    ] as const;

    it.each(outages)('%s: no [LOUD] line, and the rest of the cleanup runs', async (_what, failing) => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = (m, p) => (m === 'GET' && p === failing ? json(500, {}) : json(200, {}));
      const t = setup();
      t.database.exists = false;
      t.row.status = 'FAILED';
      t.row.pooler = 'shared';
      await t.p.teardown(t.row as never, secrets, { purgeObjects: true, bestEffort: true });
      expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('keeping'))).toEqual([]);
      expect(t.swept).toEqual([`pooler ${ref}`]);
      vi.restoreAllMocks();
    });

    it('a delete of it completes while Storage is unavailable, when Storage holds no tenant for it', async () => {
      answer = (m, p) => (m === 'GET' && p === '/status' ? json(500, {}) : json(200, {}));
      const t = setup();
      t.database.exists = false;
      await t.p.runDelete(ref);
      expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
      expect(t.removed).toEqual([ref]);
    });

    // the registry row is the only thing that would ever come back for the tenant and its credentials
    for (const status of ['ACTIVE', 'FAILED']) {
      it(`${status} project deleted while Storage is down and still holds its tenant: the delete stays pending, then removes it`, async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        let down = true;
        answer = (m, p) => (down && m === 'GET' && p === '/status' ? json(500, {}) : json(200, {}));
        const t = setup();
        t.database.exists = false;
        t.row.status = status;
        t.recorded.add(ref);
        await t.p.delete(ref);
        await vi.waitFor(() => expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain('still holds the tenant'));
        expect(t.removed).toEqual([]);
        expect(t.row.status).toBe('DELETING');
        expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('keeping the Storage tenant and database'))).toEqual([]);

        down = false;
        expect(await recoverStuck(t.p, 0)).toEqual([ref]);
        expect(calls).toContain(`DELETE 5001 /tenants/${ref}`);
        expect(t.removed).toEqual([ref]);
      });
    }
  });

  it("a delete removes this project's files from the storage volume and no other project's", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const other = 'jihgfedcba';
    const dir = mkdtempSync(join(tmpdir(), 'mb-teardown-'));
    const paths = (r: string) => [`local/${r}/docs/a.txt/v1`, `multiparts/up-${r}/local/${r}/docs/big.bin/v1/part-1`];
    for (const f of [...paths(ref), ...paths(other)]) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), 'x');
    }
    answer = () => json(200, []);
    const t = setup();
    t.deps.storageFiles = new StorageFiles(dir);
    await t.p.runDelete(ref);
    expect(paths(ref).map((f) => existsSync(join(dir, f)))).toEqual([false, false]);
    expect(paths(other).map((f) => existsSync(join(dir, f)))).toEqual([true, true]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a confirmed absence (empty 404) skips the purge and still deletes', async () => {
    answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? { status: 404, body: '' } : json(200, {}));
    const t = setup();
    await t.p.runDelete(ref);
    expect(calls.some((c) => c.includes('/bucket'))).toBe(false);
    expect(t.removed).toEqual([ref]);
  });
});
