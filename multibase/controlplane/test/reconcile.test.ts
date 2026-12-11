import { describe, expect, it, vi } from 'vitest';
import { reconcile } from '../src/reconcile.js';
import type { Provisioner } from '../src/provision.js';

function fakeProvisioner(opts: { rows: number; dbs: string[]; prune: boolean; containers?: string[] }) {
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

  it('prunes those orphans when MULTIBASE_RECONCILE_PRUNE=1', async () => {
    const { p, removeOrphan } = fakeProvisioner({ rows: 0, dbs: ['app_abcdefghij'], prune: true });
    await reconcile(p);
    expect(removeOrphan).toHaveBeenCalledWith('abcdefghij');
  });
});
