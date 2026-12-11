import { activeRoute, pausedRoute } from './caddy.js';
import { projectHost } from './containers.js';
import type { Provisioner } from './provision.js';
import { REF_RE } from './sql.js';

const log = (msg: string): void => console.log(`[reconcile] ${msg}`);

const refOf = (s: string, re: RegExp): string | undefined => {
  const m = re.exec(s);
  return m?.[1] !== undefined && REF_RE.test(m[1]) ? m[1] : undefined;
};

// Registry wins (spec 5.3): anything running or stored without a registry row is removed, transient states are finished.
export async function reconcile(p: Provisioner): Promise<void> {
  const { registry, db, docker, caddy, storage, cfg } = p.deps;
  const rows = await registry.list();
  const known = new Set(rows.map((r) => r.ref));

  const found = new Set<string>();
  const dbs = await db.admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname ~ '^app_[a-z]{10}$'");
  for (const r of dbs.rows) found.add(r.datname.slice(4));
  const roles = await db.admin.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname ~ '^(auth|pgrst|stor|rt|fn|dash)_[a-z]{10}$'");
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

  const orphans = [...found].filter((ref) => !known.has(ref));
  if (rows.length === 0 && dbs.rowCount && dbs.rowCount > 0 && !cfg.prune) {
    log(`registry is empty but ${dbs.rowCount} app_* database(s) exist; removing nothing (set MULTIBASE_RECONCILE_PRUNE=1 to prune)`);
    return;
  }
  for (const ref of orphans) {
    log(`removing orphan ${ref}`);
    await p.locked(ref, () => p.removeOrphan(ref)).catch((e: unknown) => console.error(`[reconcile] orphan ${ref}: ${String(e)}`));
  }

  for (const row of rows) {
    await p
      .locked(row.ref, async () => {
        const current = await registry.get(row.ref);
        if (!current) return;
        const secrets = registry.secretsOf(current);
        switch (current.status) {
          case 'CREATING':
            log(`${row.ref} was mid-create: rolling back`);
            await p.teardown(current, secrets, { purgeObjects: false });
            await registry.setStatus(row.ref, 'FAILED');
            break;
          case 'FAILED':
            await p.teardown(current, secrets, { purgeObjects: false });
            break;
          case 'DELETING':
            log(`${row.ref} was mid-delete: finishing`);
            await p.teardown(current, secrets, { purgeObjects: true });
            await registry.remove(row.ref);
            break;
          case 'PAUSING':
            await p.stopRuntime(current);
            await registry.setStatus(row.ref, 'PAUSED');
            break;
          case 'RESUMING':
          case 'ACTIVE':
            await p.ensureRuntime(current, secrets);
            if (current.status === 'RESUMING') {
              await p.waitHealthy(current, secrets, 120_000);
              await registry.setStatus(row.ref, 'ACTIVE');
            }
            break;
          case 'PAUSED':
            await caddy.upsertRoute(pausedRoute(row.ref, projectHost(cfg, row.ref)));
            await docker.stop(`auth-${row.ref}`);
            await docker.stop(`rest-${row.ref}`);
            break;
        }
      })
      .catch((e: unknown) => console.error(`[reconcile] ${row.ref}: ${e instanceof Error ? e.message : String(e)}`));
  }
}

// Caddy loses admin-pushed routes when it restarts; re-add any that are missing.
export async function repairRoutes(p: Provisioner): Promise<void> {
  const { registry, caddy, cfg } = p.deps;
  const have = new Set(await caddy.routeIds());
  for (const row of await registry.list()) {
    if (have.has(`proj-${row.ref}`)) continue;
    if (row.status === 'ACTIVE') {
      await caddy.upsertRoute(activeRoute({ ref: row.ref, host: projectHost(cfg, row.ref), storage: row.storage !== 'off', realtime: row.realtime !== 'off' }));
      log(`restored route for ${row.ref}`);
    } else if (row.status === 'PAUSED') {
      await caddy.upsertRoute(pausedRoute(row.ref, projectHost(cfg, row.ref)));
      log(`restored paused route for ${row.ref}`);
    }
  }
}
