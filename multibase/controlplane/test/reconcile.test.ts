import { describe, expect, it, vi } from 'vitest';
import { reconcile, reconcileUntilDone } from '../src/reconcile.js';
import { Provisioner } from '../src/provision.js';

function fakeProvisioner(opts: { rows: number; dbs: string[]; prune: boolean; containers?: string[]; files?: string[] }) {
  const removeOrphan = vi.fn(async () => undefined);
  const p = {
    deps: {
      cfg: { prune: opts.prune, domain: 'localhost' },
      registry: { list: async () => Array.from({ length: opts.rows }, () => ({})), get: async () => undefined },
      db: {
        admin: {
          query: async (sql: string) => {
            if (sql.includes('pg_database')) return { rows: opts.dbs.map((d) => ({ datname: d })), rowCount: opts.dbs.length };
            return { rows: [], rowCount: 0 };
          },
        },
      },
      docker: { listProjectContainers: async () => (opts.containers ?? []).map((c) => ({ name: `auth-${c}`, project: c, running: true })) },
      caddy: { routeIds: async () => [] },
      storage: { available: async () => false, listTenants: async () => [] },
      pooler: { enabled: false },
      functionsStore: { listProjects: async () => [] },
      storageFiles: { listProjects: async () => opts.files ?? [] },
    },
    locked: <T>(_ref: string, fn: () => Promise<T>) => fn(),
    removeOrphan,
  } as unknown as Provisioner;
  return { p, removeOrphan };
}

describe('reconcile', () => {
  it('removes nothing when the registry is empty but app_* databases exist (empty-registry guard)', async () => {
    const { p, removeOrphan } = fakeProvisioner({ rows: 0, dbs: ['app_abcdefghij'], prune: false, containers: ['abcdefghij'] });
    await reconcile(p);
    expect(removeOrphan).not.toHaveBeenCalled();
  });

  it('prunes those orphans, data included, when MULTIBASE_RECONCILE_PRUNE=1', async () => {
    const { p, removeOrphan } = fakeProvisioner({ rows: 0, dbs: ['app_abcdefghij'], prune: true });
    await reconcile(p);
    expect(removeOrphan).toHaveBeenCalledWith('abcdefghij', { purgeData: true });
  });

  // B3: a registry restored from an older backup is nonempty but does not know newer projects; their data is the only copy
  it('without the flag an orphan of a NONEMPTY registry loses its runtime only (purgeData false) and is logged once with [ORPHAN]', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { p, removeOrphan } = fakeProvisioner({ rows: 1, dbs: ['app_abcdefghij'], prune: false });
    await reconcile(p);
    expect(removeOrphan).toHaveBeenCalledTimes(1);
    expect(removeOrphan).toHaveBeenCalledWith('abcdefghij', { purgeData: false });
    const orphanLines = warn.mock.calls.filter((c) => String(c[0]).startsWith('[ORPHAN] abcdefghij'));
    expect(orphanLines).toHaveLength(1);
    warn.mockRestore();
  });

  it('with the flag a nonempty registry orphan is removed with its data and no [ORPHAN] warning is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { p, removeOrphan } = fakeProvisioner({ rows: 1, dbs: ['app_abcdefghij'], prune: true });
    await reconcile(p);
    expect(removeOrphan).toHaveBeenCalledWith('abcdefghij', { purgeData: true });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    log.mockRestore();
  });
});

describe('reconcile: files left on the storage volume', () => {
  it('a project known only by its directory there is an orphan', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { p, removeOrphan } = fakeProvisioner({ rows: 1, dbs: [], prune: false, files: ['abcdefghij'] });
    await reconcile(p);
    expect(removeOrphan).toHaveBeenCalledWith('abcdefghij', { purgeData: false });
    warn.mockRestore();
  });
});

describe('Provisioner.removeOrphan', () => {
  const ref = 'abcdefghij';
  function setup() {
    const calls: string[] = [];
    const deps = {
      cfg: { realtimeEnabled: true },
      caddy: { removeRoute: async () => void calls.push('caddy route') },
      docker: { remove: async (n: string) => void calls.push(`container ${n}`) },
      // each records the ref it was given: removing another project's things must not pass
      functionsStore: { removeProject: async (r: string) => void calls.push(`functions dir ${r}`) },
      storageFiles: { removeProject: async (r: string) => void calls.push(`storage files ${r}`) },
      storage: { available: async () => true, deleteTenant: async (r: string) => void calls.push(`storage tenant ${r}`) },
      realtime: { available: async () => true, deleteTenant: async (r: string) => void calls.push(`realtime tenant ${r}`) },
      pooler: { available: async () => true, deleteTenant: async (r: string) => void calls.push(`pooler tenant ${r}`) },
      db: { admin: { query: async (s: string) => (calls.push(`sql ${s.split(' ').slice(0, 3).join(' ')}`), { rows: [], rowCount: 0 }) } },
    };
    return { p: new Provisioner(deps as never), calls };
  }

  it('purgeData false: containers, route and tenants go; the database, roles, Storage tenant and functions source stay', async () => {
    const { p, calls } = setup();
    await p.removeOrphan(ref, { purgeData: false });
    expect(calls).toContain('caddy route');
    expect(calls.filter((c) => c.startsWith('container '))).toHaveLength(3);
    expect(calls.filter((c) => /^(storage tenant|storage files|functions dir)/.test(c))).toEqual([]);
    expect(calls).toEqual(expect.arrayContaining([`realtime tenant ${ref}`, `pooler tenant ${ref}`]));
    expect(calls.some((c) => c.startsWith('sql'))).toBe(false); // no DROP DATABASE / DROP ROLE, no slot clean-up
  });

  it('purgeData true: everything goes, the database last', async () => {
    const { p, calls } = setup();
    await p.removeOrphan(ref, { purgeData: true });
    expect(calls).toEqual(expect.arrayContaining([`storage tenant ${ref}`, `storage files ${ref}`, `functions dir ${ref}`]));
    expect(calls.some((c) => c.startsWith('sql DROP DATABASE'))).toBe(true);
  });
});

describe('B1: the startup reconcile is retried until one run succeeds', () => {
  it('retries a failing run with 5 s, 15 s, 60 s and then 60 s again, and stops after the first success', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const waits: number[] = [];
    let n = 0;
    const run = vi.fn(async () => {
      if (++n <= 5) throw new Error('registry down');
    });
    const attempts = await reconcileUntilDone(run, { sleep: async (ms) => void waits.push(ms) });
    expect(attempts).toBe(6);
    expect(run).toHaveBeenCalledTimes(6);
    expect(waits).toEqual([5_000, 15_000, 60_000, 60_000, 60_000]);
    vi.restoreAllMocks();
  });

  it('a first-time success runs once and never sleeps', async () => {
    const sleep = vi.fn(async () => undefined);
    expect(await reconcileUntilDone(async () => undefined, { sleep })).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never overlaps two runs: the next attempt starts only after the previous one finished and its wait elapsed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let running = 0;
    let peak = 0;
    let n = 0;
    const run = async (): Promise<void> => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (++n < 3) throw new Error('slow failure');
    };
    await reconcileUntilDone(run, { sleep: () => new Promise((r) => setTimeout(r, 1)) });
    expect(peak).toBe(1);
    expect(n).toBe(3);
    vi.restoreAllMocks();
  });
  // that the real startup caller does not await it: startup.test.ts
});

// A CREATING or FAILED row left by a crash is dismantled with the same best-effort purge as runCreate's rollback: a purge failure or a
// missing Storage service keeps the tenant and database without throwing, and the next start retries the FAILED row. DELETING stays fail-closed.
describe('reconcile teardown of CREATING / FAILED / DELETING rows', () => {
  const ref = 'abcdefghij';
  function setup(status: string, storage: { available: boolean; purgeFails: boolean }) {
    const calls: string[] = [];
    const moves: string[] = [];
    const removed: string[] = [];
    const row = { ref, name: 'n', status, realtime: 'off', storage: 'shared', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0) };
    const deps = {
      cfg: { prune: false, domain: 'localhost', realtimeEnabled: false },
      registry: {
        list: async () => [{ ...row }],
        get: async () => ({ ...row }),
        backfillSecrets: async () => ({ service_role_key: 'k', passwords: {} }),
        remove: async (r: string) => void removed.push(r),
        setStatusIf: async (_r: string, from: string, to: string) => (moves.push(`${from}->${to}`), true),
      },
      // these rows still have their project database (the case with nothing left is in teardown-storage.test.ts)
      db: {
        admin: { query: async (s: string) => (calls.push(`sql ${s.slice(0, 20)}`), { rows: [], rowCount: s.startsWith('SELECT 1 FROM pg_database') ? 1 : 0 }) },
        // the project database, as stor_<ref>: no multipart upload tables here
        withClient: async (_u: string, _p: string, _d: string, fn: (c: { query: () => Promise<unknown> }) => Promise<unknown>) => fn({ query: async () => ({ rows: [{ ok: false }] }) }),
      },
      docker: { listProjectContainers: async () => [], remove: async () => undefined },
      caddy: { routeIds: async () => [], removeRoute: async () => undefined },
      storage: {
        available: async () => storage.available,
        listTenants: async () => [],
        hasTenant: async () => true,
        purgeObjects: async () => {
          calls.push('purge');
          if (storage.purgeFails) throw new Error('storage down');
        },
        deleteTenant: async () => void calls.push('delete tenant'),
      },
      realtime: { available: async () => false },
      pooler: { enabled: false, available: async () => false },
      functionsStore: { listProjects: async () => [], removeProject: async () => undefined },
      storageFiles: { listProjects: async () => [], removeProject: async () => undefined },
    };
    return { p: new Provisioner(deps as never), calls, moves, removed };
  }
  const quiet = () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  };

  for (const status of ['CREATING', 'FAILED']) {
    for (const [what, storage] of [
      ['a failing purge', { available: true, purgeFails: true }],
      ['Storage unavailable', { available: false, purgeFails: false }],
    ] as const) {
      it(`${status}: ${what} keeps the tenant and database without throwing`, async () => {
        const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const t = setup(status, { ...storage });
        await reconcile(t.p);
        expect(t.calls).not.toContain('delete tenant');
        expect(t.calls.some((c) => c.startsWith('sql DROP'))).toBe(false);
        expect(t.removed).toEqual([]);
        expect(t.moves).toEqual(status === 'CREATING' ? ['CREATING->FAILED'] : []);
        expect(err.mock.calls.some((c) => String(c[0]).includes('[LOUD]'))).toBe(true);
        expect(err.mock.calls.some((c) => String(c[0]).startsWith('[reconcile]'))).toBe(false); // nothing was thrown into the per-project catch
        vi.restoreAllMocks();
      });
    }
  }

  it('FAILED: the start after Storage recovered purges, then deletes the tenant and drops the database', async () => {
    quiet();
    const storage = { available: false, purgeFails: false };
    const t = setup('FAILED', storage);
    await reconcile(t.p);
    expect(t.calls.some((c) => c.startsWith('sql DROP'))).toBe(false);
    storage.available = true;
    await reconcile(t.p);
    const drop = t.calls.findIndex((c) => c.startsWith('sql DROP DATABASE'));
    expect(t.calls.indexOf('purge')).toBeGreaterThanOrEqual(0);
    expect(t.calls.indexOf('delete tenant')).toBeGreaterThan(t.calls.indexOf('purge'));
    expect(drop).toBeGreaterThan(t.calls.indexOf('delete tenant'));
    vi.restoreAllMocks();
  });

  it('DELETING stays fail-closed: a failing purge keeps the tenant, the database and the row', async () => {
    quiet();
    const t = setup('DELETING', { available: true, purgeFails: true });
    await reconcile(t.p);
    expect(t.calls).not.toContain('delete tenant');
    expect(t.calls.some((c) => c.startsWith('sql DROP DATABASE'))).toBe(false);
    expect(t.removed).toEqual([]);
    vi.restoreAllMocks();
  });
});
