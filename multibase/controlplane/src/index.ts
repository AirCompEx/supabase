import { CaddyAdmin } from './caddy.js';
import { bootstrapDatabase } from './bootstrap.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { Docker } from './docker.js';
import { FunctionsStore } from './functions.js';
import { runAuditPurge } from './erasure.js';
import { HealthChecker } from './health.js';
import { sleep } from './http.js';
import { Provisioner } from './provision.js';
import { reconcile, reconcileUntilDone, recoverStuck, repairRoutes } from './reconcile.js';
import { PoolerAdmin } from './pooler.js';
import { RealtimeAdmin } from './realtime.js';
import { Registry } from './registry.js';
import { buildServer } from './server.js';
import { StorageAdmin } from './storage.js';
import { StorageFiles, SWEEP_INTERVAL_MS } from './storage-files.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = createDb(cfg);
  const docker = new Docker(cfg.dockerSocket);
  const caddy = new CaddyAdmin(cfg.caddySocket);
  const storage = new StorageAdmin(cfg.storageAdminKey, cfg.domain);
  const storageFiles = new StorageFiles(cfg.storageDir, cfg.tusUrlExpiryMs);
  const registry = new Registry(db, new Map([[cfg.masterKeyId, cfg.masterKey]]), cfg.masterKeyId);
  const realtime = new RealtimeAdmin(cfg.realtimeApiJwtSecret, cfg.domain);
  const pooler = new PoolerAdmin(cfg.supavisorApiJwtSecret);
  const functionsStore = new FunctionsStore(cfg.functionsDir, new URL('../../functions/main/index.ts', import.meta.url));
  const health = new HealthChecker(cfg, db, docker, storage, realtime, pooler);
  // which installation made a project container (scripts/teardown.mjs removes only its own); failing to learn it is not fatal
  const installId = cfg.installId || (await docker.ownComposeProject().catch(() => undefined));
  if (!installId) console.error('[controlplane] compose project unknown: new project containers get no multibase.install label (teardown then matches them by network)');
  const provisioner = new Provisioner({ cfg, db, registry, docker, caddy, storage, storageFiles, realtime, pooler, functionsStore, health, ...(installId ? { installId } : {}) });

  await bootstrapDatabase(cfg, db);
  // before serving or reconciling: both can copy multibase_template
  await provisioner.recoverRealtimeTemplate();
  await registry.assertKeysKnown();
  const migrated = await registry.migrateSecrets((ref, fn) => provisioner.locked(ref, fn), { migrateLegacy: cfg.migrateLegacySecrets });
  if (migrated > 0) console.log(`[controlplane] re-sealed ${migrated} project secret blob(s) bound to their project`);
  if (cfg.migrateLegacySecrets) console.log('[controlplane] MULTIBASE_MIGRATE_LEGACY_SECRETS is set but no longer needed: remove it from the control plane environment (pre-v2 blobs are refused from now on)');

  const app = await buildServer(provisioner);
  await app.listen({ host: '0.0.0.0', port: cfg.port });
  console.log(`[controlplane] listening on :${cfg.port}`);

  const shutdown = (): void => {
    void app.close().then(() => db.close()).finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  for (let i = 0; i < 60 && !(await caddy.ready()); i++) await sleep(1000);
  // the full reconcile is retried (5 s, 15 s, 60 s, then every 60 s) until one run succeeds; it never holds up the server or the timers below
  void reconcileUntilDone(() => reconcile(provisioner));

  // every 3 s: a recreated Caddy has no admin-pushed routes, so they are put back within seconds (logged once per distinct error)
  let lastRouteError = '';
  let repairing = false; // repairs wait for project locks (a create holds one for minutes): never let ticks pile up behind them
  setInterval(() => {
    if (repairing) return;
    repairing = true;
    void repairRoutes(provisioner)
      .then(() => { lastRouteError = ''; })
      .catch((e: unknown) => {
        const msg = String(e);
        if (msg !== lastRouteError) console.error(`[routes] ${msg}`);
        lastRouteError = msg;
      })
      .finally(() => { repairing = false; });
  }, 3_000);
  // every 30 s: a row stuck in PAUSING/RESUMING for over cfg.stuckMinutes (a transient registry error, a failed undo) is finished by
  // re-running its sequence; separate from the route repair above so a long sequence never delays routes. A pass recovers up to
  // STUCK_RECOVERY_CONCURRENCY projects at once and skips a project whose lock is held (retried next tick), so one long sequence
  // does not keep the projects after it waiting while the pass is active.
  let recovering = false;
  setInterval(() => {
    if (recovering) return;
    recovering = true;
    void recoverStuck(provisioner, cfg.stuckMinutes * 60_000)
      .catch((e: unknown) => console.error(`[reconcile] stuck recovery: ${String(e)}`))
      .finally(() => { recovering = false; });
  }, 30_000);
  // retention (90 days): once at startup, so restarts more frequent than the interval cannot starve it, then daily; every project whose
  // database exists, paused ones included
  const purgeAudit = (): void => void runAuditPurge(registry, db).catch((e: unknown) => console.error(`[audit] ${String(e)}`));
  purgeAudit();
  setInterval(purgeAudit, 24 * 3600 * 1000);
  // hourly: what Storage itself never removes, the sidecars of resumable uploads whose object was deleted since (by the project's
  // users, not through this process) and unfinished uploads past their expiry
  const sweepUploads = async (): Promise<void> => {
    for (const row of await registry.list()) {
      if (row.storage === 'off') continue;
      await storageFiles
        .removeStaleSidecars(row.ref)
        .then(() => storageFiles.removeExpiredUploads(row.ref))
        .catch((e: unknown) => console.error(`[storage-sweep] ${row.ref}: ${String(e)}`));
    }
  };
  const sweep = (): void => void sweepUploads().catch((e: unknown) => console.error(`[storage-sweep] ${String(e)}`));
  sweep();
  setInterval(sweep, SWEEP_INTERVAL_MS);
}

main().catch((err: unknown) => {
  console.error(`[controlplane] fatal: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
