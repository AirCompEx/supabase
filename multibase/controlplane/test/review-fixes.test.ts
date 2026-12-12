import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { newProjectSecrets } from '../src/crypto.js';
import { Provisioner } from '../src/provision.js';
import { reconcile, recoverStuck } from '../src/reconcile.js';
import type { ProjectRow, Status } from '../src/registry.js';

const ref = 'abcdefghij';
const other = 'bbbbbbbbbb';
const env = { MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent', REALTIME_ENABLED: '1', REALTIME_API_JWT_SECRET: 'r' };
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

interface World {
  poolerUp?: boolean;
  realtimeUp?: boolean;
  storageUp?: boolean;
  realtimeEnabled?: boolean;
  // tenants recorded in the services' own metadata databases
  poolerRows?: string[];
  realtimeRows?: string[];
  status?: Status;
  features?: Partial<Pick<ProjectRow, 'realtime' | 'storage' | 'functions' | 'pooler'>>;
  refs?: string[];
}

function world(o: World = {}) {
  const calls: string[] = [];
  const up = { pooler: o.poolerUp ?? true, realtime: o.realtimeUp ?? true, storage: o.storageUp ?? true };
  const metadata = { '_supavisor.tenants': new Set(o.poolerRows ?? []), '_realtime.tenants': new Set(o.realtimeRows ?? []) };
  const secrets = newProjectSecrets();
  const rows = new Map(
    (o.refs ?? [ref]).map((r) => [
      r,
      { ref: r, name: 'n', status: o.status ?? 'ACTIVE', realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(0), updated_at: new Date(0), ...o.features } as ProjectRow,
    ]),
  );
  const client = {
    query: async (sql: string, args?: unknown[]) => {
      if (sql.includes('to_regclass')) return { rows: [{ ok: true }], rowCount: 1 };
      const table = (['_supavisor.tenants', '_realtime.tenants'] as const).find((t) => sql.includes(t));
      if (!table) return { rows: [], rowCount: 0 };
      if (sql.startsWith('DELETE')) {
        calls.push(`delete metadata ${table} ${String(args?.[0])}`);
        metadata[table].delete(String(args?.[0]));
        return { rows: [], rowCount: 1 };
      }
      if (args) return { rows: [], rowCount: metadata[table].has(String(args[0])) ? 1 : 0 };
      return { rows: [...metadata[table]].map((external_id) => ({ external_id })), rowCount: metadata[table].size };
    },
  };
  const deps = {
    cfg: loadConfig(o.realtimeEnabled === false ? { ...env, REALTIME_ENABLED: '0' } : env),
    registry: {
      list: async () => [...rows.values()].map((r) => ({ ...r })),
      get: async (r: string) => (rows.has(r) ? { ...rows.get(r)! } : undefined),
      secretsOf: () => secrets,
      backfillSecrets: async () => secrets,
      setPooler: async () => undefined,
      remove: async (r: string) => void rows.delete(r),
      setStatusIf: async (r: string, from: Status, to: Status) => {
        const row = rows.get(r);
        if (!row || row.status !== from) return false;
        row.status = to;
        return true;
      },
    },
    db: {
      admin: {
        query: async (sql: string) => {
          calls.push(`sql ${sql}`);
          return { rows: [], rowCount: 0 };
        },
      },
      asAdmin: async <T>(_database: string, fn: (c: typeof client) => Promise<T>) => fn(client),
    },
    caddy: { routeIds: async () => [], removeRoute: async () => undefined, upsertRoute: async () => void calls.push('route') },
    docker: { listProjectContainers: async () => [], remove: async () => undefined, stop: async () => undefined },
    functionsStore: { listProjects: async () => [], removeProject: async () => undefined },
    storageFiles: { listProjects: async () => [], removeProject: async () => undefined },
    storage: {
      available: async () => up.storage,
      listTenants: async () => [],
      registerTenant: async () => void calls.push('storage register'),
      hasTenant: async () => false,
      deleteTenant: async () => undefined,
    },
    realtime: {
      available: async () => up.realtime,
      listTenants: async () => [],
      registerTenant: async () => void calls.push('realtime register'),
      deleteTenant: async (r: string) => void calls.push(`realtime delete ${r}`),
    },
    pooler: {
      enabled: true,
      available: async () => up.pooler,
      hasTenant: async () => true,
      putTenant: async (t: { ref: string }) => void calls.push(`pooler put ${t.ref}`),
      deleteTenant: async (r: string) => void calls.push(`pooler delete ${r}`),
    },
  };
  const p = new Provisioner(deps as never);
  const dropped = (): boolean => calls.some((c) => c.startsWith('sql DROP DATABASE'));
  return { p, calls, rows, up, metadata, dropped, status: () => rows.get(ref)?.status };
}

describe('a restored copy under another compose project name stays on its own volumes and containers', () => {
  it('compose.yaml derives the names the control plane hands to Docker from the project name', () => {
    const compose = readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8');
    expect(compose).toContain('FUNCTIONS_VOLUME: ${COMPOSE_PROJECT_NAME:-multibase}_functions-data');
    expect(compose).toContain('GATEWAY_CONTAINER: ${COMPOSE_PROJECT_NAME:-multibase}-caddy-1');
  });
});

describe('pause reports PAUSED only once the pooler tenant is confirmed gone', () => {
  it('Supavisor admin down with the tenant still recorded: stays PAUSING, is not rolled back to ACTIVE, and finishes later', async () => {
    const w = world({ status: 'PAUSING', features: { pooler: 'shared' }, poolerUp: false, poolerRows: [ref] });
    const undo = vi.spyOn(w.p, 'ensureRuntime').mockResolvedValue(undefined);
    await expect(w.p.runPause(ref)).rejects.toThrow(/pooler/);
    expect(w.status()).toBe('PAUSING');
    expect(undo).not.toHaveBeenCalled();
    w.up.pooler = true;
    expect(await recoverStuck(w.p, 0)).toEqual([ref]);
    expect(w.calls).toContain(`pooler delete ${ref}`);
    expect(w.status()).toBe('PAUSED');
  });

  it('Supavisor admin down and no tenant recorded: nothing to remove, PAUSED', async () => {
    const w = world({ status: 'PAUSING', features: { pooler: 'shared' }, poolerUp: false });
    await w.p.runPause(ref);
    expect(w.status()).toBe('PAUSED');
  });
});

describe('delete removes the Realtime and pooler tenants or does not finish', () => {
  for (const [what, o] of [
    ['Realtime', { features: { realtime: 'shared' }, realtimeUp: false, realtimeRows: [ref] }],
    ['the pooler', { features: { pooler: 'shared' }, poolerUp: false, poolerRows: [ref] }],
  ] as const) {
    it(`${what} unavailable with the tenant recorded: the database and the row stay, and the delete is retried`, async () => {
      const w = world({ status: 'DELETING', ...o });
      await expect(w.p.runDelete(ref)).rejects.toThrow(/unavailable/);
      expect(w.dropped()).toBe(false);
      expect(w.status()).toBe('DELETING');
      w.up.realtime = w.up.pooler = true;
      expect(await recoverStuck(w.p, 0)).toEqual([ref]);
      expect(w.calls.some((c) => /^(realtime|pooler) delete/.test(c))).toBe(true);
      expect(w.dropped()).toBe(true);
      expect(w.rows.size).toBe(0);
    });
  }

  it('unavailable but no tenant recorded (a create that never got that far): the delete completes', async () => {
    const w = world({ status: 'DELETING', features: { realtime: 'shared', pooler: 'shared' }, realtimeUp: false, poolerUp: false });
    await w.p.runDelete(ref);
    expect(w.rows.size).toBe(0);
  });

  it('Realtime switched off since: there is no API and no process, so its stored tenant is deleted directly', async () => {
    const w = world({ status: 'DELETING', features: { realtime: 'shared' }, realtimeEnabled: false, realtimeUp: false, realtimeRows: [ref] });
    await w.p.runDelete(ref);
    expect(w.calls).toContain(`delete metadata _realtime.tenants ${ref}`);
    expect(w.rows.size).toBe(0);
  });
});

describe('startup retries a project that failed to come up, without holding the others', () => {
  it('a failing project is retried with the backoff until it succeeds; the next project does not wait for it', async () => {
    const w = world({ refs: [ref, other] });
    const order: string[] = [];
    let failures = 2;
    vi.spyOn(w.p, 'ensureRuntime').mockImplementation(async (row) => {
      order.push(row.ref);
      if (row.ref === ref && failures-- > 0) throw new Error('docker hiccup');
    });
    const waits: number[] = [];
    const gates: (() => void)[] = [];
    const sleep = (ms: number): Promise<void> => (waits.push(ms), new Promise<void>((r) => gates.push(r)));
    // returns with the first retry still waiting: the other project was set up, and nothing hangs on the failed one
    await reconcile(w.p, { sleep });
    expect(order).toEqual([ref, other]);
    for (let i = 0; i < 2; i++) {
      gates.shift()!();
      await tick();
    }
    expect(order).toEqual([ref, other, ref, ref]);
    expect(gates).toHaveLength(0);
    expect(waits).toEqual([5_000, 15_000]);
  });
});

describe('startup does not wait for a shared service that is down', () => {
  it('Storage down: the other services and the route are set up, the project is reported incomplete and retried', async () => {
    const w = world({ features: { storage: 'shared', realtime: 'shared', pooler: 'shared' }, storageUp: false });
    vi.spyOn(w.p, 'ensureDatabase').mockResolvedValue(undefined);
    vi.spyOn(w.p, 'ensureContainers').mockResolvedValue(undefined);
    vi.spyOn(w.p, 'ensurePoolerTenant').mockImplementation(async () => void w.calls.push('pooler put'));
    const secrets = newProjectSecrets();
    const started = Date.now();
    await expect(w.p.ensureRuntime(w.rows.get(ref)!, secrets, { waitForServices: false })).rejects.toThrow(/storage/);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(w.calls).toEqual(expect.arrayContaining(['realtime register', 'pooler put', 'route']));
  });
});

describe('a template migration interrupted by a crash is cleaned up at startup', () => {
  const closed = (calls: string[]): boolean => calls.includes('sql ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS false');

  it('closes the template, ends its sessions and removes the temporary tenant through Realtime', async () => {
    const w = world({ realtimeRows: ['tmpl'] });
    await w.p.recoverRealtimeTemplate();
    expect(closed(w.calls)).toBe(true);
    expect(w.calls.some((c) => c.includes('pg_terminate_backend') && c.includes('multibase_template'))).toBe(true);
    expect(w.calls).toContain('realtime delete tmpl');
  });

  it('Realtime not started yet (or switched off): the stored tenant is deleted directly', async () => {
    const w = world({ realtimeUp: false, realtimeRows: ['tmpl'] });
    await w.p.recoverRealtimeTemplate();
    expect(closed(w.calls)).toBe(true);
    expect(w.calls).toContain('delete metadata _realtime.tenants tmpl');
  });
});
