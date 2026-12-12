import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeRoute } from '../src/caddy.js';
import { loadConfig } from '../src/config.js';
import { newProjectSecrets } from '../src/crypto.js';
import { auditPurgeRefs, purgeAuditLogs, runAuditPurge } from '../src/erasure.js';
import { FunctionsStore } from '../src/functions.js';
import { Provisioner } from '../src/provision.js';
import { reconcile, recoverStuck } from '../src/reconcile.js';
import type { ProjectRow, Registry, Status } from '../src/registry.js';

const ref = 'abcdefghij';
const env = { MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' };
const cfg = loadConfig(env);
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const secrets = newProjectSecrets();

// a registry whose writes yield, like a real UPDATE; setStatusIf is a real compare-and-set on the in-memory row
function fakeRegistry(status: Status) {
  const row = { ref, name: 'n', status, realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date() } as ProjectRow;
  const registry = {
    get: async () => ({ ...row }),
    list: async () => [{ ...row }],
    setStatus: async (_r: string, s: Status) => {
      await tick();
      row.status = s;
    },
    setStatusIf: async (_r: string, from: Status | Status[], to: Status) => {
      await tick();
      if (!(Array.isArray(from) ? from : [from]).includes(row.status)) return false;
      row.status = to;
      return true;
    },
    remove: async () => undefined,
    backfillSecrets: async () => secrets,
    secretsOf: () => secrets,
  };
  return { row, registry: registry as unknown as Registry };
}

describe('F1: completion transitions never overwrite DELETING', () => {
  it('create -> DELETE during create -> create completes: the status stays DELETING and the queued delete runs after the create', async () => {
    const { registry, row } = fakeRegistry('CREATING');
    const p = new Provisioner({ cfg, registry } as never);
    const order: string[] = [];
    let deleteRan!: () => void;
    const deleteDone = new Promise<void>((r) => (deleteRan = r));
    vi.spyOn(p, 'ensureRuntime').mockImplementation(async () => {
      await p.delete(ref); // the API accepted a DELETE while the create task runs
    });
    vi.spyOn(p, 'waitHealthy').mockResolvedValue(undefined);
    vi.spyOn(p, 'runDelete').mockImplementation(async () => {
      order.push('delete');
      deleteRan();
    });
    await p.locked(ref, async () => {
      await p.runCreate(ref);
      order.push('create-done');
      expect(row.status).toBe('DELETING'); // old code: ACTIVE, and a crash here would keep a deleted-by-request project
    });
    await deleteDone; // the queued teardown runs once the create released the lock
    expect(order).toEqual(['create-done', 'delete']);
  });

  it('a create that fails while DELETING does NOT roll back (the queued fail-closed delete owns the teardown) and leaves DELETING', async () => {
    const { registry, row } = fakeRegistry('CREATING');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'ensureRuntime').mockImplementation(async () => {
      await p.delete(ref);
      throw new Error('boom');
    });
    const teardown = vi.spyOn(p, 'teardown').mockResolvedValue(undefined);
    vi.spyOn(p, 'runDelete').mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await p.runCreate(ref);
    expect(teardown).not.toHaveBeenCalled();
    expect(row.status).toBe('DELETING');
  });

  it('a create that fails while still CREATING rolls back (best-effort purge) and ends FAILED', async () => {
    const { registry, row } = fakeRegistry('CREATING');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'ensureRuntime').mockRejectedValue(new Error('boom'));
    const teardown = vi.spyOn(p, 'teardown').mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await p.runCreate(ref);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(teardown.mock.calls[0]![2]).toEqual({ purgeObjects: true, bestEffort: true });
    expect(row.status).toBe('FAILED');
  });

  it('a normal create still ends ACTIVE, a failed one FAILED', async () => {
    const ok = fakeRegistry('CREATING');
    const p1 = new Provisioner({ cfg, registry: ok.registry } as never);
    vi.spyOn(p1, 'ensureRuntime').mockResolvedValue(undefined);
    vi.spyOn(p1, 'waitHealthy').mockResolvedValue(undefined);
    await p1.runCreate(ref);
    expect(ok.row.status).toBe('ACTIVE');
    const bad = fakeRegistry('CREATING');
    const p2 = new Provisioner({ cfg, registry: bad.registry } as never);
    vi.spyOn(p2, 'ensureRuntime').mockRejectedValue(new Error('x'));
    vi.spyOn(p2, 'teardown').mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await p2.runCreate(ref);
    expect(bad.row.status).toBe('FAILED');
  });

  it('pause and resume completions do not overwrite DELETING either', async () => {
    const a = fakeRegistry('PAUSING');
    const pa = new Provisioner({ cfg, registry: a.registry } as never);
    vi.spyOn(pa, 'stopRuntime').mockImplementation(async () => void (await pa.delete(ref)));
    vi.spyOn(pa, 'runDelete').mockResolvedValue(undefined);
    await pa.runPause(ref);
    expect(a.row.status).toBe('DELETING');
    const b = fakeRegistry('RESUMING');
    const pb = new Provisioner({ cfg, registry: b.registry } as never);
    vi.spyOn(pb, 'ensureRuntime').mockImplementation(async () => void (await pb.delete(ref)));
    vi.spyOn(pb, 'waitHealthy').mockResolvedValue(undefined);
    vi.spyOn(pb, 'runDelete').mockResolvedValue(undefined);
    await pb.runResume(ref);
    expect(b.row.status).toBe('DELETING');
  });
});

describe('F2: a failed pause or resume settles in a stable status', () => {
  it('failed pause: the runtime is restored and the status returns to ACTIVE (retryable), the error still surfaces', async () => {
    const { registry, row } = fakeRegistry('PAUSING');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'stopRuntime').mockRejectedValue(new Error('docker stop failed'));
    const restore = vi.spyOn(p, 'ensureRuntime').mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(p.runPause(ref)).rejects.toThrow('docker stop failed');
    expect(restore).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('ACTIVE');
  });

  it('failed resume: the half-started runtime is stopped again and the status returns to PAUSED', async () => {
    const { registry, row } = fakeRegistry('RESUMING');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'ensureRuntime').mockResolvedValue(undefined);
    vi.spyOn(p, 'waitHealthy').mockRejectedValue(new Error('not healthy'));
    const stop = vi.spyOn(p, 'stopRuntime').mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(p.runResume(ref)).rejects.toThrow('not healthy');
    expect(stop).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('PAUSED');
  });

  it('when the undo itself fails no stable status is claimed: the row keeps PAUSING (route and containers are in an unknown state)', async () => {
    const { registry, row } = fakeRegistry('PAUSING');
    const p = new Provisioner({ cfg, registry } as never);
    vi.spyOn(p, 'stopRuntime').mockRejectedValue(new Error('a'));
    vi.spyOn(p, 'ensureRuntime').mockRejectedValue(new Error('b'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(p.runPause(ref)).rejects.toThrow('a');
    expect(row.status).toBe('PAUSING'); // old code: ACTIVE while the route was already removed
  });

  describe('completion writes survive a transient registry error', () => {
    // registry whose setStatusIf throws for the first `failures` calls
    function flaky(status: Status, failures: number) {
      const f = fakeRegistry(status);
      const real = f.registry.setStatusIf.bind(f.registry);
      let left = failures;
      let calls = 0;
      (f.registry as unknown as { setStatusIf: unknown }).setStatusIf = async (r: string, from: Status | Status[], to: Status) => {
        calls++;
        if (left-- > 0) throw new Error('registry connection reset');
        return real(r, from, to);
      };
      return { ...f, calls: () => calls };
    }
    const noWait = (p: Provisioner): void => {
      p.completionRetryMs = [0, 0, 0];
    };

    it('PAUSING -> PAUSED is retried', async () => {
      const f = flaky('PAUSING', 2);
      const p = new Provisioner({ cfg, registry: f.registry } as never);
      noWait(p);
      vi.spyOn(p, 'stopRuntime').mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await p.runPause(ref);
      expect(f.row.status).toBe('PAUSED');
      expect(f.calls()).toBe(3);
    });

    it('RESUMING -> ACTIVE is retried', async () => {
      const f = flaky('RESUMING', 3);
      const p = new Provisioner({ cfg, registry: f.registry } as never);
      noWait(p);
      vi.spyOn(p, 'ensureRuntime').mockResolvedValue(undefined);
      vi.spyOn(p, 'waitHealthy').mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await p.runResume(ref);
      expect(f.row.status).toBe('ACTIVE');
    });

    it('the settle-back after a failed pause is retried too', async () => {
      const f = flaky('PAUSING', 1);
      const p = new Provisioner({ cfg, registry: f.registry } as never);
      noWait(p);
      vi.spyOn(p, 'stopRuntime').mockRejectedValue(new Error('docker stop failed'));
      vi.spyOn(p, 'ensureRuntime').mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(p.runPause(ref)).rejects.toThrow('docker stop failed');
      expect(f.row.status).toBe('ACTIVE');
    });

    it('a registry that never recovers surfaces the error and leaves the transitional status for recoverStuck', async () => {
      const f = flaky('PAUSING', 99);
      const p = new Provisioner({ cfg, registry: f.registry } as never);
      noWait(p);
      vi.spyOn(p, 'stopRuntime').mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(p.runPause(ref)).rejects.toThrow('registry connection reset');
      expect(f.calls()).toBe(4);
      expect(f.row.status).toBe('PAUSING');
    });
  });

  describe('recoverStuck: the periodic finisher of PAUSING/RESUMING rows', () => {
    const minAge = 120_000;
    function stuck(status: Status, ageMs: number) {
      const f = fakeRegistry(status);
      f.row.updated_at = new Date(1_000_000 - ageMs);
      const touch = f.registry.setStatusIf.bind(f.registry);
      // a real UPDATE refreshes updated_at
      (f.registry as unknown as { setStatusIf: unknown }).setStatusIf = async (r: string, from: Status | Status[], to: Status) => {
        const ok = await touch(r, from, to);
        if (ok) f.row.updated_at = new Date(1_000_000);
        return ok;
      };
      const p = new Provisioner({ cfg, registry: f.registry } as never);
      const pause = vi.spyOn(p, 'runPause').mockResolvedValue(undefined);
      const resume = vi.spyOn(p, 'runResume').mockResolvedValue(undefined);
      return { ...f, p, pause, resume };
    }
    const now = (): number => 1_000_000;

    it('re-runs a PAUSING row older than the threshold, and RESUMING likewise', async () => {
      const a = stuck('PAUSING', minAge + 1);
      expect(await recoverStuck(a.p, minAge, now)).toEqual([ref]);
      expect(a.pause).toHaveBeenCalledWith(ref);
      const b = stuck('RESUMING', minAge + 1);
      expect(await recoverStuck(b.p, minAge, now)).toEqual([ref]);
      expect(b.resume).toHaveBeenCalledWith(ref);
    });

    it('leaves a young row (a sequence is probably still running), a stable row, and skips a row whose lock is held (retried next tick)', async () => {
      const young = stuck('PAUSING', 1000);
      expect(await recoverStuck(young.p, minAge, now)).toEqual([]);
      expect(young.pause).not.toHaveBeenCalled();
      const stable = stuck('ACTIVE', minAge * 10);
      expect(await recoverStuck(stable.p, minAge, now)).toEqual([]);
      const held = stuck('PAUSING', minAge * 2);
      let release!: () => void;
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const holder = held.p.locked(ref, () => new Promise<void>((r) => { release = r; started(); }));
      await running;
      expect(await recoverStuck(held.p, minAge, now)).toEqual([]); // the holder is the sequence that owns the row: not waited for
      expect(held.pause).not.toHaveBeenCalled();
      release();
      await holder;
      expect(await recoverStuck(held.p, minAge, now)).toEqual([ref]); // the next tick takes it, the row still being PAUSING and old
      expect(held.pause).toHaveBeenCalledTimes(1);
    });

    it('skips a row another sequence finished before recoverStuck got the lock', async () => {
      const s = stuck('PAUSING', minAge * 2);
      let release!: () => void;
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const holder = s.p.locked(ref, async () => {
        await new Promise<void>((r) => { release = r; started(); });
        s.row.status = 'PAUSED'; // the owner completed
      });
      await running;
      const skipped = recoverStuck(s.p, minAge, now);
      release();
      await holder;
      await skipped;
      expect(await recoverStuck(s.p, minAge, now)).toEqual([]); // the next tick sees PAUSED
      expect(s.pause).not.toHaveBeenCalled();
    });

    // two projects share a registry; the first has a held lock
    function twoProjects(statusA: Status, statusB: Status) {
      const mk = (r: string, status: Status) => ({ ref: r, name: 'n', status, realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date(1_000_000 - minAge * 2) }) as ProjectRow;
      const rows = new Map<string, ProjectRow>([['aaaaaaaaaa', mk('aaaaaaaaaa', statusA)], ['bbbbbbbbbb', mk('bbbbbbbbbb', statusB)]]);
      const registry = {
        list: async () => [...rows.values()].map((r) => ({ ...r })),
        get: async (r: string) => (rows.has(r) ? { ...rows.get(r)! } : undefined),
        setStatusIf: async (r: string, from: Status | Status[], to: Status) => {
          await tick();
          const row = rows.get(r);
          if (!row || !(Array.isArray(from) ? from : [from]).includes(row.status)) return false;
          row.status = to;
          row.updated_at = new Date(1_000_000);
          return true;
        },
      };
      const p = new Provisioner({ cfg, registry } as never);
      const pause = vi.spyOn(p, 'runPause').mockResolvedValue(undefined);
      const resume = vi.spyOn(p, 'runResume').mockResolvedValue(undefined);
      return { rows, p, pause, resume };
    }

    it('a project whose lock is held for a long time does not block the recovery of a later project', async () => {
      const t = twoProjects('PAUSING', 'RESUMING');
      let release!: () => void;
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const holder = t.p.locked('aaaaaaaaaa', () => new Promise<void>((r) => { release = r; started(); })); // a create/resume holding it for minutes
      await running;
      // old code: awaited A's lock first, so this never settled before release()
      expect(await recoverStuck(t.p, minAge, now)).toEqual(['bbbbbbbbbb']);
      expect(t.resume).toHaveBeenCalledWith('bbbbbbbbbb');
      expect(t.pause).not.toHaveBeenCalled();
      release();
      await holder;
    });

    it('runs at most 3 recoveries at once, and does not wait for one to finish before starting the next', async () => {
      const mk = (i: number) => ({ ref: `r${String(i).padStart(9, 'a')}`.slice(0, 10), name: 'n', status: 'PAUSING', realtime: 'off', storage: 'off', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date(1_000_000 - minAge * 2) }) as ProjectRow;
      const rows = new Map(Array.from({ length: 6 }, (_, i) => [mk(i).ref, mk(i)] as const));
      expect(rows.size).toBe(6);
      const registry = {
        list: async () => [...rows.values()].map((r) => ({ ...r })),
        get: async (r: string) => ({ ...rows.get(r)! }),
        setStatusIf: async () => true,
      };
      const p = new Provisioner({ cfg, registry } as never);
      let active = 0;
      let peak = 0;
      const gates: (() => void)[] = [];
      vi.spyOn(p, 'runPause').mockImplementation(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => gates.push(r));
        active--;
      });
      const done = recoverStuck(p, minAge, now);
      await tick(20);
      expect(active).toBe(3);
      while (gates.length > 0 || active > 0) {
        gates.splice(0).forEach((g) => g());
        await tick(5);
      }
      expect(await done).toHaveLength(6);
      expect(peak).toBe(3);
    });

    // F6 of the review: the compare-and-set that touches updated_at was ignored, so a DELETE accepted between the re-read and the
    // touch still had its project resumed
    it('a project that became DELETING between the re-read and the touch is left alone: no runResume, no runPause, not reported', async () => {
      const s = stuck('RESUMING', minAge * 2);
      const real = s.registry.setStatusIf.bind(s.registry);
      let gate!: () => void;
      const gated = new Promise<void>((r) => (gate = r));
      let reached!: () => void;
      const atTouch = new Promise<void>((r) => (reached = r));
      (s.registry as unknown as { setStatusIf: unknown }).setStatusIf = async (r: string, from: Status | Status[], to: Status) => {
        reached();
        await gated; // the touch is in flight...
        return real(r, from, to); // ...and the row is compared when it lands
      };
      const done = recoverStuck(s.p, minAge, now);
      await atTouch;
      s.row.status = 'DELETING'; // DELETE accepted under the transition lock meanwhile
      gate();
      expect(await done).toEqual([]);
      expect(s.resume).not.toHaveBeenCalled();
      expect(s.pause).not.toHaveBeenCalled();
      expect(s.row.status).toBe('DELETING');
    });

    it('a failing sequence is logged, not thrown, and its row is touched so it retries after the threshold, not every tick', async () => {
      const s = stuck('RESUMING', minAge * 2);
      s.resume.mockRejectedValue(new Error('still down'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await recoverStuck(s.p, minAge, now)).toEqual([ref]);
      expect(await recoverStuck(s.p, minAge, now)).toEqual([]); // updated_at was refreshed before the attempt
    });
  });

  function recon(status: Status) {
    const { registry, row } = fakeRegistry(status);
    const deps = {
      cfg,
      registry,
      db: { admin: { query: async () => ({ rows: [], rowCount: 0 }) } },
      docker: { listProjectContainers: async () => [] },
      caddy: { routeIds: async () => [`proj-${ref}`], upsertRoute: async () => undefined },
      storage: { available: async () => false },
      realtime: { available: async () => false },
      pooler: { enabled: false, available: async () => false },
      functionsStore: { listProjects: async () => [] },
    };
    return { p: new Provisioner(deps as never), row };
  }

  it('startup reconcile settles PAUSING -> PAUSED', async () => {
    const { p, row } = recon('PAUSING');
    vi.spyOn(p, 'stopRuntime').mockResolvedValue(undefined);
    await reconcile(p);
    expect(row.status).toBe('PAUSED');
  });

  it('startup reconcile: PAUSING whose stop fails -> ACTIVE; RESUMING that never gets healthy -> PAUSED', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = recon('PAUSING');
    vi.spyOn(a.p, 'stopRuntime').mockRejectedValue(new Error('x'));
    vi.spyOn(a.p, 'ensureRuntime').mockResolvedValue(undefined);
    await reconcile(a.p);
    expect(a.row.status).toBe('ACTIVE');
    const b = recon('RESUMING');
    vi.spyOn(b.p, 'ensureRuntime').mockResolvedValue(undefined);
    vi.spyOn(b.p, 'waitHealthy').mockRejectedValue(new Error('x'));
    vi.spyOn(b.p, 'stopRuntime').mockResolvedValue(undefined);
    await reconcile(b.p);
    expect(b.row.status).toBe('PAUSED');
  });

  it('startup reconcile: a healthy RESUMING row becomes ACTIVE', async () => {
    const { p, row } = recon('RESUMING');
    vi.spyOn(p, 'ensureRuntime').mockResolvedValue(undefined);
    vi.spyOn(p, 'waitHealthy').mockResolvedValue(undefined);
    await reconcile(p);
    expect(row.status).toBe('ACTIVE');
  });
});

describe('F3: audit-log purge covers every project whose database exists', () => {
  const rowsOf = (...s: Status[]) => s.map((status, i) => ({ ref: `ref${i}`, status }) as unknown as ProjectRow);

  it('selects every status: a FAILED create whose rollback failed (or CREATING / DELETING) can still own app_<ref>', () => {
    const rows = rowsOf('ACTIVE', 'PAUSED', 'PAUSING', 'RESUMING', 'CREATING', 'DELETING', 'FAILED');
    expect(auditPurgeRefs(rows)).toEqual(['ref0', 'ref1', 'ref2', 'ref3', 'ref4', 'ref5', 'ref6']);
  });

  it('runAuditPurge deletes in the database of an ACTIVE, a PAUSED and a FAILED project, and of one being deleted', async () => {
    const touched: string[] = [];
    const db = {
      asAdmin: async (database: string, fn: (c: { query: (s: string) => Promise<unknown> }) => Promise<unknown>) => {
        touched.push(database);
        return fn({ query: async (s: string) => void expect(s).toContain('audit_log_entries') });
      },
    };
    const registry = { list: async () => [{ ref: 'aaaaaaaaaa', status: 'ACTIVE' }, { ref: 'bbbbbbbbbb', status: 'PAUSED' }, { ref: 'cccccccccc', status: 'DELETING' }, { ref: 'dddddddddd', status: 'FAILED' }] };
    await runAuditPurge(registry as never, db as never);
    expect(touched).toEqual(['app_aaaaaaaaaa', 'app_bbbbbbbbbb', 'app_cccccccccc', 'app_dddddddddd']);
  });

  it('one failing project does not stop the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const seen: string[] = [];
    const db = {
      asAdmin: async (database: string) => {
        seen.push(database);
        if (database === 'app_aaaaaaaaaa') throw new Error('no table');
      },
    };
    await purgeAuditLogs(db as never, ['aaaaaaaaaa', 'bbbbbbbbbb']);
    expect(seen).toEqual(['app_aaaaaaaaaa', 'app_bbbbbbbbbb']);
  });
});

describe('F4: concurrent deploys of one function', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function store() {
    const dir = mkdtempSync(join(tmpdir(), 'mb-fn-race-'));
    dirs.push(dir);
    const main = join(dir, 'main-src.ts');
    writeFileSync(main, '// router');
    return { dir, s: new FunctionsStore(join(dir, 'data'), new URL(`file:///${main.replace(/\\/g, '/')}`)) };
  }

  it('many concurrent deploys of the same name all succeed, the content is one of them, no temp file is left', async () => {
    const { dir, s } = store();
    const sources = Array.from({ length: 12 }, (_, i) => `// version ${i}\n`);
    const results = await Promise.allSettled(sources.map((src) => s.put(ref, 'hello', src)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const fnDir = join(dir, 'data', ref, 'hello');
    expect(sources).toContain(readFileSync(join(fnDir, 'index.ts'), 'utf8'));
    expect(readdirSync(fnDir)).toEqual(['index.ts']);
  });

  it('deploys of the same name are applied in call order (the last call wins)', async () => {
    const { dir, s } = store();
    await Promise.all([s.put(ref, 'f', 'one'), s.put(ref, 'f', 'two'), s.put(ref, 'f', 'three')]);
    expect(readFileSync(join(dir, 'data', ref, 'f', 'index.ts'), 'utf8')).toBe('three');
  });

  it('a delete racing a deploy of the same name neither throws nor leaves a temp file', async () => {
    const { dir, s } = store();
    await s.put(ref, 'f', 'one');
    const results = await Promise.allSettled([s.put(ref, 'f', 'two'), s.remove(ref, 'f')]);
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(existsSync(join(dir, 'data', ref, 'f'))).toBe(false);
  });

  it('a failed write leaves no temp file and does not block the next deploy', async () => {
    const { dir, s } = store();
    await s.put(ref, 'f', 'one');
    await expect(s.put(ref, 'f', 'x'.repeat(600 * 1024))).rejects.toThrow(/over/);
    await s.put(ref, 'f', 'two');
    expect(readdirSync(join(dir, 'data', ref, 'f'))).toEqual(['index.ts']);
  });
});

describe('F5: a new project database refuses connections until its ACL is final', () => {
  function run(exists: boolean) {
    const log: string[] = [];
    const query = async (sql: string, args?: unknown[]) => {
      log.push(sql);
      if (sql.includes('FROM pg_database WHERE datname')) return exists ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (sql.includes('pg_db_role_setting')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM pg_roles')) return { rows: [], rowCount: 0 };
      void args;
      return { rows: [], rowCount: 0 };
    };
    const asAdmin = async (_db: string, fn: (c: { query: (s: string) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => fn({ query: async (s) => (log.push(`IN-DB ${s}`), { rows: [] }) });
    const p = new Provisioner({ cfg, db: { admin: { query }, asAdmin } } as never);
    return { log, go: () => p.ensureDatabase({ ref, storage: 'off', realtime: 'off', functions: 'off', pooler: 'off' } as ProjectRow, secrets) };
  }
  const at = (log: string[], needle: string): number => {
    const i = log.findIndex((s) => s.includes(needle));
    expect(i, `no statement containing ${needle}`).toBeGreaterThanOrEqual(0);
    return i;
  };

  it('CREATE ... ALLOW_CONNECTIONS false, roles, REVOKE PUBLIC, GRANT per role, only then ALLOW_CONNECTIONS true, only then connects to the database', async () => {
    const { log, go } = run(false);
    await go();
    const create = at(log, 'CREATE DATABASE');
    expect(log[create]).toContain('ALLOW_CONNECTIONS false');
    const role = at(log, `CREATE ROLE "auth_${ref}"`);
    const revoke = at(log, 'REVOKE CONNECT ON DATABASE');
    const grant = at(log, 'GRANT CONNECT ON DATABASE');
    const open = at(log, `ALTER DATABASE "app_${ref}" WITH ALLOW_CONNECTIONS true`);
    const inDb = at(log, 'IN-DB');
    expect(create).toBeLessThan(role);
    expect(role).toBeLessThan(grant);
    expect(revoke).toBeLessThan(open);
    expect(grant).toBeLessThan(open);
    expect(open).toBeLessThan(inDb);
  });

  it('an existing database (reconcile) is never closed, and is left open after the ACL statements', async () => {
    const { log, go } = run(true);
    await go();
    expect(log.some((s) => s.includes('CREATE DATABASE'))).toBe(false);
    expect(log.some((s) => s.includes('ALLOW_CONNECTIONS false'))).toBe(false);
    expect(at(log, 'GRANT CONNECT ON DATABASE')).toBeLessThan(at(log, 'ALLOW_CONNECTIONS true'));
  });

  it('a database left closed by a crash between the two steps is opened by the re-run', async () => {
    const { log, go } = run(true);
    await go();
    expect(log.some((s) => s.includes('ALLOW_CONNECTIONS true'))).toBe(true);
  });
});

describe('F6: /graphql/v1 on a project host', () => {
  type Sub = { match?: { path?: string[] }[]; handle: { handler: string; status_code?: number; body?: string; headers?: Record<string, string[]> }[] };
  const subs = (): Sub[] => ((activeRoute({ ref, host: 'x.localhost', storage: false, realtime: false, functions: false }).handle as { routes?: Sub[] }[]).find((h) => h.routes)!.routes as Sub[]);

  it('answers a clear JSON 501 (pg_graphql is not enabled in the template), before the catch-all 404', () => {
    const routes = subs();
    const i = routes.findIndex((r) => r.match?.[0]?.path?.includes('/graphql/v1'));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(routes.length - 1);
    const h = routes[i]!.handle[0]!;
    expect(h.handler).toBe('static_response');
    expect(h.status_code).toBe(501);
    expect(h.headers?.['Content-Type']).toEqual(['application/json']);
    expect(JSON.parse(h.body!)).toMatchObject({ message: expect.stringContaining('GraphQL') });
  });
});
