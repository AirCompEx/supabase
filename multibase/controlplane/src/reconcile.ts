import { activeRoute, pausedRoute } from './caddy.js';
import { projectHost } from './containers.js';
import type { Provisioner } from './provision.js';
import { PROJECT_ROLE_RE } from './roles.js';
import { REF_RE } from './sql.js';

const log = (msg: string): void => console.log(`[reconcile] ${msg}`);

// Waits before the 2nd, 3rd and 4th attempt of the startup reconcile; the last value repeats for every attempt after that.
export const RECONCILE_RETRY_MS: readonly number[] = [5_000, 15_000, 60_000];

export interface RetryOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

const timer = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
const delayAfter = (delays: readonly number[], attempt: number): number => delays[Math.min(attempt - 1, delays.length - 1)] ?? 60_000;

// Runs the whole startup reconcile until one run returns without throwing (a thrown run is a transient failure of the registry, Docker,
// Caddy or a listing: per-project failures are caught inside reconcile, which retries each of those on its own). Strictly sequential:
// the next attempt starts only after the previous one ended and its wait elapsed, so two runs never overlap. The caller does not
// await it before serving. Returns the number of attempts it took.
export async function reconcileUntilDone(run: () => Promise<void>, opts: RetryOptions = {}): Promise<number> {
  const delays = opts.delaysMs ?? RECONCILE_RETRY_MS;
  const wait = opts.sleep ?? timer;
  for (let attempt = 1; ; attempt++) {
    try {
      await run();
      if (attempt > 1) log(`succeeded on attempt ${attempt}`);
      return attempt;
    } catch (err) {
      const next = delayAfter(delays, attempt);
      console.error(`[reconcile] attempt ${attempt} failed, retrying in ${next / 1000} s: ${err instanceof Error ? err.stack : String(err)}`);
      await wait(next);
    }
  }
}

const refOf =(s: string, re: RegExp): string | undefined => {
  const m = re.exec(s);
  return m?.[1] !== undefined && REF_RE.test(m[1]) ? m[1] : undefined;
};

// Brings one project to what its registry row says. Runs under the project lock; safe to repeat.
async function reconcileProject(p: Provisioner, ref: string): Promise<void> {
  const { registry } = p.deps;
  let current = await registry.get(ref);
  if (!current) return;
  const secrets = await registry.backfillSecrets(current);
  // projects made before the pooler existed get a shared tenant (their pool_ role is created by ensureRuntime)
  if (current.pooler === 'off' && p.deps.pooler.enabled && (current.status === 'ACTIVE' || current.status === 'PAUSED')) {
    await registry.setPooler(ref, 'shared');
    current = { ...current, pooler: 'shared' };
    log(`${ref} upgraded to pooler=shared`);
  }
  switch (current.status) {
    case 'CREATING':
      log(`${ref} was mid-create: rolling back`);
      await p.teardown(current, secrets, { purgeObjects: true, bestEffort: true });
      await registry.setStatusIf(ref, 'CREATING', 'FAILED');
      break;
    case 'FAILED':
      await p.teardown(current, secrets, { purgeObjects: true, bestEffort: true });
      break;
    case 'DELETING':
      log(`${ref} was mid-delete: finishing`);
      await p.teardown(current, secrets, { purgeObjects: true });
      await registry.remove(ref);
      break;
    // an interrupted pause/resume is finished by the same sequence the API runs, which settles in a stable status on failure too
    case 'PAUSING':
      log(`${ref} was mid-pause: finishing`);
      await p.runPause(ref);
      break;
    case 'RESUMING':
      log(`${ref} was mid-resume: finishing`);
      await p.runResume(ref);
      break;
    case 'ACTIVE':
      await p.ensureRuntime(current, secrets, { waitForServices: false });
      break;
    case 'PAUSED':
      await p.ensureDatabase(current, secrets); // the dash_ and pool_ roles and pgbouncer CONNECT exist even while paused (Studio's SQL tools keep working)
      await p.stopRuntime(current);
      break;
  }
}

// A project that failed to come up at startup is retried on its own, with the same backoff, until it succeeds: not awaited, so
// neither the other projects nor the periodic timers wait for it.
function retryProject(p: Provisioner, ref: string, opts: RetryOptions): void {
  const delays = opts.delaysMs ?? RECONCILE_RETRY_MS;
  const wait = opts.sleep ?? timer;
  void (async () => {
    for (let attempt = 1; ; attempt++) {
      await wait(delayAfter(delays, attempt));
      try {
        await p.locked(ref, () => reconcileProject(p, ref));
        log(`${ref} succeeded on retry ${attempt}`);
        return;
      } catch (e) {
        console.error(`[reconcile] ${ref}: retry ${attempt} failed, next in ${delayAfter(delays, attempt + 1) / 1000} s: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  })();
}

// Registry wins (spec 5.3): anything running or stored without a registry row is removed, transient states are finished.
export async function reconcile(p: Provisioner, retry: RetryOptions = {}): Promise<void> {
  const { registry, db, docker, caddy, storage, cfg } = p.deps;
  const rows = await registry.list();
  const known = new Set(rows.map((r) => r.ref));

  // Routes first, before the slow per-project work below (tenant waits, container starts): after a restart the project containers
  // are already running (restart: unless-stopped), so the address answers as soon as Caddy has its routes back.
  await repairRoutes(p).catch((e: unknown) => console.error(`[reconcile] early routes: ${String(e)}`));

  const found = new Set<string>();
  const dbs = await db.admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname ~ '^app_[a-z]{10}$'");
  for (const r of dbs.rows) found.add(r.datname.slice(4));
  const roles = await db.admin.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname ~ '" + PROJECT_ROLE_RE + "'");
  for (const r of roles.rows) {
    const ref = refOf(r.rolname, /_([a-z]{10})$/);
    if (ref) found.add(ref);
  }
  for (const c of await docker.listProjectContainers()) if (c.project && REF_RE.test(c.project)) found.add(c.project);
  for (const id of await caddy.routeIds()) {
    const ref = refOf(id, /^proj-([a-z]{10})$/);
    if (ref) found.add(ref);
  }
  if (await storage.available()) for (const id of await storage.listTenants()) if (REF_RE.test(id)) found.add(id);
  if (cfg.realtimeEnabled && (await p.deps.realtime.available())) for (const id of await p.deps.realtime.listTenants()) if (REF_RE.test(id)) found.add(id);

  for (const ref of await p.deps.functionsStore.listProjects()) found.add(ref);
  for (const ref of await p.deps.storageFiles.listProjects()) found.add(ref);
  if (p.deps.pooler.enabled && (await p.deps.pooler.available())) {
    for (const id of await poolerTenantIds(p)) found.add(id);
  }

  const orphans =[...found].filter((ref) => !known.has(ref));
  if (rows.length === 0 && dbs.rowCount && dbs.rowCount > 0 && !cfg.prune) {
    log(`registry is empty but ${dbs.rowCount} app_* database(s) exist; removing nothing (set MULTIBASE_RECONCILE_PRUNE=1 to prune)`);
    return;
  }
  for (const ref of orphans) {
    await p
      .locked(ref, async () => {
        // the listing is old: a project created since then is not an orphan
        if (await registry.get(ref)) return;
        // A restored (older) registry makes projects created after the backup look like orphans, and their data is the only copy:
        // without MULTIBASE_RECONCILE_PRUNE=1 only the runtime (containers, route) goes; the database, roles, Storage tenant and
        // functions source stay, and the orphan is reported once per run.
        if (cfg.prune) log(`removing orphan ${ref} with its data (MULTIBASE_RECONCILE_PRUNE=1)`);
        else console.warn(`[ORPHAN] ${ref} has no registry row: containers and route removed, data (database, roles, Storage tenant, functions source) left in place; set MULTIBASE_RECONCILE_PRUNE=1 to remove it`);
        await p.removeOrphan(ref, { purgeData: cfg.prune });
      })
      .catch((e: unknown) => console.error(`[reconcile] orphan ${ref}: ${String(e)}`));
  }

  for (const row of rows) {
    await p
      .locked(row.ref, () => reconcileProject(p, row.ref))
      .catch((e: unknown) => {
        console.error(`[reconcile] ${row.ref}: ${e instanceof Error ? e.message : String(e)}; retrying in the background`);
        retryProject(p, row.ref, retry);
      });
  }
}

// Periodic recovery of a row left in PAUSING/RESUMING/DELETING (a transient registry error after the work was done, an undo that
// failed, or a shared service that did not confirm a tenant removal):
// the status is only changed by a sequence running under the project lock, so once the lock is ours and the row is still transitional
// and not recently touched, no sequence owns it any more and it is run again. Every step is idempotent and failure-safe (settleBack).
// Returns the refs it re-ran. `minAgeMs`: how long a row may sit in the status before this takes it (config stuckMinutes).
// Projects are recovered at most STUCK_RECOVERY_CONCURRENCY at a time, and a project whose lock is held is skipped, not waited for:
// the holder is the sequence that owns the row (a create or resume holds the lock for minutes), and the next tick looks again. Waiting
// would keep every later project's recovery behind it for as long as the pass runs.
export const STUCK_RECOVERY_CONCURRENCY = 3;

export async function recoverStuck(p: Provisioner, minAgeMs: number, now: () => number = Date.now, concurrency = STUCK_RECOVERY_CONCURRENCY): Promise<string[]> {
  const { registry } = p.deps;
  const old = (r: { updated_at: Date }): boolean => now() - r.updated_at.getTime() >= minAgeMs;
  const rerun: string[] = [];
  const candidates = (await registry.list()).filter((r) => (r.status === 'PAUSING' || r.status === 'RESUMING' || r.status === 'DELETING') && old(r));

  const recoverOne = async (listed: (typeof candidates)[number]): Promise<void> => {
    const outcome = await p.tryLocked(listed.ref, async () => {
      // the listing is old: whoever held the lock may have finished it (or the project was deleted) meanwhile
      const row = await registry.get(listed.ref);
      if (!row || row.status !== listed.status || !old(row)) return;
      // touch updated_at first, so a sequence that keeps failing is retried every minAgeMs and not on every tick. This compare-and-set is
      // also the check-and-start: a DELETE accepted since the re-read above (status DELETING, set under the transition lock, which this
      // lock does not exclude) makes it fail, and then nothing is started for that row.
      if (!(await registry.setStatusIf(row.ref, row.status, row.status))) {
        log(`${row.ref} is no longer ${row.status} (changed while recovering); leaving it`);
        return;
      }
      log(`${row.ref} has been ${row.status} for over ${Math.round(minAgeMs / 1000)} s with nothing running: finishing`);
      rerun.push(row.ref);
      await (row.status === 'PAUSING' ? p.runPause(row.ref) : row.status === 'RESUMING' ? p.runResume(row.ref) : p.runDelete(row.ref));
    });
    if (!outcome.ran) log(`${listed.ref} is busy (its lock is held); retrying on the next tick`);
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < candidates.length) {
      const listed = candidates[next++]!;
      await recoverOne(listed).catch((e: unknown) => console.error(`[reconcile] stuck ${listed.status} ${listed.ref}: ${e instanceof Error ? e.message : String(e)}`));
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), candidates.length) }, worker));
  return rerun;
}

// Supavisor has no list endpoint; its tenants live in its own metadata database
export async function poolerTenantIds(p: Provisioner): Promise<Set<string>> {
  const tenants = await p.deps.db.asAdmin('_supabase', (c) => c.query<{ external_id: string }>('SELECT external_id FROM _supavisor.tenants'));
  return new Set(tenants.rows.map((t) => t.external_id).filter((id) => REF_RE.test(id)));
}

// Periodic repair (every few seconds). The listing below is only a hint of what MAY need work: every action is taken under the
// project's lock on a row re-read there, so a pause/delete that finished after the listing is never undone (stale-row race).
// Caddy loses admin-pushed routes when it restarts; re-add any that are missing. Pooler tenants follow the status: an ACTIVE
// project has one, anything else (PAUSING/PAUSED/DELETING/FAILED/no row) has none.
export async function repairRoutes(p: Provisioner): Promise<void> {
  const { registry, caddy, cfg, pooler } = p.deps;
  const have = new Set(await caddy.routeIds());
  const poolerUp = pooler.enabled && (await pooler.available());
  let tenants = new Set<string>();
  let tenantError: unknown;
  if (poolerUp) {
    try {
      tenants = await poolerTenantIds(p);
    } catch (e) {
      tenantError = e; // route repair below must not wait on the pooler's metadata; reported after it
    }
  }
  const rows = await registry.list();
  const known = new Set(rows.map((r) => r.ref));

  for (const listed of rows) {
    const wantsTenant = (r: { status: string; pooler: string }): boolean => r.status === 'ACTIVE' && r.pooler !== 'off';
    // CREATING/RESUMING own their tenant and hold the lock for minutes: waiting on it would stall every other project's repair
    const inFlight = listed.status === 'CREATING' || listed.status === 'RESUMING';
    const maybeTenantWork = poolerUp && tenantError === undefined && !inFlight && wantsTenant(listed) !== tenants.has(listed.ref);
    const maybeRouteWork = !have.has(`proj-${listed.ref}`) && (listed.status === 'ACTIVE' || listed.status === 'PAUSED');
    if (!maybeTenantWork && !maybeRouteWork) continue;
    await p
      .locked(listed.ref, async () => {
        const row = await registry.get(listed.ref);
        if (!row) return;
        if (maybeTenantWork) {
          if (wantsTenant(row)) {
            if (!(await pooler.hasTenant(row.ref))) {
              await p.ensurePoolerTenant(row);
              log(`restored pooler tenant for ${row.ref}`);
            }
          } else {
            await pooler.deleteTenant(row.ref);
            log(`removed pooler tenant of ${row.ref} (status ${row.status})`);
          }
        }
        if (maybeRouteWork) {
          if (row.status === 'ACTIVE') {
            await caddy.upsertRoute(activeRoute({ ref: row.ref, host: projectHost(cfg, row.ref), storage: row.storage !== 'off', realtime: row.realtime !== 'off', functions: row.functions !== 'off' }));
            log(`restored route for ${row.ref}`);
          } else if (row.status === 'PAUSED') {
            await caddy.upsertRoute(pausedRoute(row.ref, projectHost(cfg, row.ref)));
            log(`restored paused route for ${row.ref}`);
          }
        }
      })
      .catch((e: unknown) => console.error(`[routes] ${listed.ref}: ${e instanceof Error ? e.message : String(e)}`));
  }

  // tenants of projects that no longer exist
  for (const id of tenants) {
    if (known.has(id)) continue;
    await p
      .locked(id, async () => {
        if (await registry.get(id)) return;
        await pooler.deleteTenant(id);
        log(`removed pooler tenant ${id} (no such project)`);
      })
      .catch((e: unknown) => console.error(`[routes] pooler tenant ${id}: ${e instanceof Error ? e.message : String(e)}`));
  }
  if (tenantError !== undefined) throw tenantError;
}
