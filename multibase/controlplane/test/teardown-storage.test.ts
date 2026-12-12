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

const ref = 'abcdefghij';
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' });
const secrets = newProjectSecrets();
const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });

function setup() {
  const sql: string[] = [];
  const removed: string[] = [];
  const row = { ref, name: 'n', status: 'DELETING', realtime: 'off', storage: 'shared', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0) };
  const moves: string[] = [];
  const deps = {
    cfg,
    registry: {
      get: async () => row,
      secretsOf: () => secrets,
      remove: async (r: string) => void removed.push(r),
      setStatusIf: async (_r: string, from: string, to: string) => (moves.push(`${from}->${to}`), true),
    },
    caddy: { removeRoute: async () => undefined },
    docker: { remove: async () => undefined },
    functionsStore: { removeProject: async () => undefined },
    storage: new StorageAdmin('k', 'localhost'),
    realtime: { available: async () => false },
    pooler: { available: async () => false },
    db: { admin: { query: async (s: string) => (sql.push(s), { rows: [], rowCount: 0 }) } },
  };
  return { p: new Provisioner(deps as never), sql, removed, moves, row };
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

  // B2: the route and the Storage tenant are live while a create runs, so its rollback purges objects too; but a failed create must
  // not stay half-built because Storage cannot be asked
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

    it('the purge FAILS: logged loudly, the tenant is still deleted, the database dropped, the row FAILED', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = (m, p) => {
        if (m === 'GET' && p === `/tenants/${ref}`) return json(200, { id: ref });
        if (m === 'GET' && p === '/status') return json(200, {});
        if (m === 'GET' && p === '/bucket') return json(500, { error: 'down' });
        return json(200, {});
      };
      const t = setup();
      await failCreate(t);
      expect(err.mock.calls.some((c) => String(c[0]).includes('[LOUD]') && String(c[0]).includes('could not purge Storage objects'))).toBe(true);
      expect(calls).toContain(`DELETE 5001 /tenants/${ref}`);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
      expect(t.moves).toEqual(['CREATING->FAILED']);
      vi.restoreAllMocks();
    });

    it('the tenant LOOKUP fails: same outcome', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? json(500, {}) : json(200, {}));
      const t = setup();
      await failCreate(t);
      expect(err.mock.calls.some((c) => String(c[0]).includes('[LOUD]') && String(c[0]).includes('storage tenant lookup'))).toBe(true);
      expect(calls).toContain(`DELETE 5001 /tenants/${ref}`);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
      expect(t.moves).toEqual(['CREATING->FAILED']);
      vi.restoreAllMocks();
    });

    it('Storage down altogether: loud log, the teardown still finishes', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      answer = () => json(500, {}); // /status fails: storage.available() is false
      const t = setup();
      await failCreate(t);
      expect(err.mock.calls.some((c) => String(c[0]).includes('[LOUD]'))).toBe(true);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(true);
      expect(t.moves).toEqual(['CREATING->FAILED']);
      vi.restoreAllMocks();
    });

    // the DELETE arrives after runCreate re-read the status, while the rollback is already purging
    it.each([
      ['the purge fails', '/bucket'],
      ['the tenant lookup fails', `/tenants/${ref}`],
      ['Storage is unavailable', '/status'],
    ])('a DELETE accepted during the rollback and %s: the tenant and database are left to the queued delete', async (_what, failing) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const t = setup();
      answer = (m, p) => {
        if (m === 'GET' && p === failing) {
          t.row.status = 'DELETING';
          return json(500, {});
        }
        return m === 'GET' && p === `/tenants/${ref}` ? json(200, { id: ref }) : json(200, {});
      };
      await failCreate(t);
      expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
      expect(t.sql.some((s) => /DROP DATABASE/.test(s))).toBe(false);
      vi.restoreAllMocks();
    });

    it('a DELETE (purgeObjects without bestEffort) still stops on the same failure', async () => {
      answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? json(500, {}) : json(200, {}));
      const t = setup();
      await expect(t.p.runDelete(ref)).rejects.toThrow(/storage tenant lookup/);
    });
  });

  it('a confirmed absence (empty 404) skips the purge and still deletes', async () => {
    answer = (m, p) => (m === 'GET' && p === `/tenants/${ref}` ? { status: 404, body: '' } : json(200, {}));
    const t = setup();
    await t.p.runDelete(ref);
    expect(calls.some((c) => c.includes('/bucket'))).toBe(false);
    expect(t.removed).toEqual([ref]);
  });
});
