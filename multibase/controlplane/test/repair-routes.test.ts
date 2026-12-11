import { describe, expect, it, vi } from 'vitest';
import { repairRoutes } from '../src/reconcile.js';
import type { Provisioner } from '../src/provision.js';

type Row = { ref: string; status: string; pooler: string; storage: string; realtime: string; functions: string };
const REF_A = 'aaaaaaaaaa';
const REF_B = 'bbbbbbbbbb';
const row = (ref: string, status: string, pooler = 'shared'): Row => ({ ref, status, pooler, storage: 'off', realtime: 'off', functions: 'off' });

// `beforeLock` runs when a task asks for the project lock, before the task body: the moment a concurrent pause/delete can finish
function fake(opts: { rows: Row[]; tenants: string[]; routes?: string[]; beforeLock?: (ref: string, rows: Row[]) => void }) {
  const rows = opts.rows;
  const tenants = new Set(opts.tenants);
  const ensurePoolerTenant = vi.fn(async (r: Row) => void tenants.add(r.ref));
  const deleteTenant = vi.fn(async (ref: string) => void tenants.delete(ref));
  const upsertRoute = vi.fn(async () => undefined);
  const p = {
    deps: {
      cfg: { domain: 'localhost' },
      registry: {
        list: async () => rows.map((r) => ({ ...r })),
        get: async (ref: string) => {
          const r = rows.find((x) => x.ref === ref);
          return r ? { ...r } : undefined;
        },
      },
      db: { asAdmin: async () => ({ rows: [...tenants].map((external_id) => ({ external_id })) }) },
      caddy: { routeIds: async () => opts.routes ?? rows.map((r) => `proj-${r.ref}`), upsertRoute },
      pooler: { enabled: true, available: async () => true, hasTenant: async (ref: string) => tenants.has(ref), deleteTenant },
    },
    locked: async <T>(ref: string, fn: () => Promise<T>) => {
      opts.beforeLock?.(ref, rows);
      return fn();
    },
    ensurePoolerTenant,
  } as unknown as Provisioner;
  return { p, tenants, ensurePoolerTenant, deleteTenant, upsertRoute };
}

describe('repairRoutes: stale rows (listed outside the lock) never undo a pause or delete', () => {
  it('does not re-create the pooler tenant of a project that was ACTIVE when listed but PAUSED when the lock was acquired', async () => {
    const t = fake({
      rows: [row(REF_A, 'ACTIVE')],
      tenants: [],
      beforeLock: (_ref, rows) => {
        rows[0]!.status = 'PAUSED';
      },
    });
    await repairRoutes(t.p);
    expect(t.ensurePoolerTenant).not.toHaveBeenCalled();
    expect(t.tenants.has(REF_A)).toBe(false);
  });

  it('does not re-create the tenant of a project deleted between the listing and the lock', async () => {
    const t = fake({
      rows: [row(REF_A, 'ACTIVE')],
      tenants: [],
      beforeLock: (_ref, rows) => void rows.splice(0),
    });
    await repairRoutes(t.p);
    expect(t.ensurePoolerTenant).not.toHaveBeenCalled();
  });

  it('does not put back the ACTIVE route of a project paused after the listing', async () => {
    const t = fake({
      rows: [row(REF_A, 'ACTIVE')],
      tenants: [REF_A],
      routes: [],
      beforeLock: (_ref, rows) => {
        rows[0]!.status = 'PAUSED';
      },
    });
    await repairRoutes(t.p);
    const calls = t.upsertRoute.mock.calls as unknown as Array<[{ handle: Array<{ status_code?: number }> }]>;
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]![0])).toContain('project paused'); // the paused route, never the active one
  });

  it('restores the tenant of a project that is still ACTIVE under the lock', async () => {
    const t = fake({ rows: [row(REF_A, 'ACTIVE')], tenants: [] });
    await repairRoutes(t.p);
    expect(t.ensurePoolerTenant).toHaveBeenCalledTimes(1);
    expect(t.tenants.has(REF_A)).toBe(true);
  });

  it('does not restore a tenant for pooler=off', async () => {
    const t = fake({ rows: [row(REF_A, 'ACTIVE', 'off')], tenants: [] });
    await repairRoutes(t.p);
    expect(t.ensurePoolerTenant).not.toHaveBeenCalled();
  });
});

describe('repairRoutes: pooler tenants of projects that should not have one are removed', () => {
  it('removes tenants of PAUSED/PAUSING/DELETING/FAILED projects and of projects with no row, keeps the ACTIVE one', async () => {
    const refs = ['cccccccccc', 'dddddddddd', 'eeeeeeeeee', 'ffffffffff'];
    const t = fake({
      rows: [row(REF_A, 'ACTIVE'), row(refs[0]!, 'PAUSED'), row(refs[1]!, 'PAUSING'), row(refs[2]!, 'DELETING'), row(refs[3]!, 'FAILED')],
      tenants: [REF_A, ...refs, REF_B], // REF_B has no registry row
    });
    await repairRoutes(t.p);
    expect([...t.tenants]).toEqual([REF_A]);
    expect(t.deleteTenant).toHaveBeenCalledTimes(5);
  });

  it('keeps the tenant of a project that was created between the listing and the lock (row exists under the lock)', async () => {
    const rows: Row[] = [];
    const t = fake({ rows, tenants: [REF_B], beforeLock: (_ref, r) => void (r.length === 0 && r.push(row(REF_B, 'ACTIVE'))) });
    // the listing is empty, the tenant exists, then the row appears before the lock is taken
    await repairRoutes(t.p);
    expect(t.tenants.has(REF_B)).toBe(true);
  });

  it('leaves tenants of CREATING/RESUMING projects to their own flow', async () => {
    const t = fake({ rows: [row(REF_A, 'CREATING'), row(REF_B, 'RESUMING')], tenants: [REF_A, REF_B] });
    await repairRoutes(t.p);
    expect(t.deleteTenant).not.toHaveBeenCalled();
  });
});
