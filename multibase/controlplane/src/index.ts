import { CaddyAdmin } from './caddy.js';
import { bootstrapDatabase } from './bootstrap.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { Docker } from './docker.js';
import { purgeAuditLogs } from './erasure.js';
import { HealthChecker } from './health.js';
import { sleep } from './http.js';
import { Provisioner } from './provision.js';
import { reconcile, repairRoutes } from './reconcile.js';
import { RealtimeAdmin } from './realtime.js';
import { Registry } from './registry.js';
import { buildServer } from './server.js';
import { StorageAdmin } from './storage.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const db = createDb(cfg);
  const docker = new Docker(cfg.dockerSocket);
  const caddy = new CaddyAdmin(cfg.caddySocket);
  const storage = new StorageAdmin(cfg.storageAdminKey, cfg.domain);
  const registry = new Registry(db, new Map([[cfg.masterKeyId, cfg.masterKey]]), cfg.masterKeyId);
  const realtime = new RealtimeAdmin(cfg.realtimeApiJwtSecret, cfg.domain);
  const health = new HealthChecker(cfg, db, docker, storage, realtime);
  const provisioner = new Provisioner({ cfg, db, registry, docker, caddy, storage, realtime, health });

  await bootstrapDatabase(cfg, db);
  await registry.assertKeysKnown();

  const app = await buildServer(provisioner);
  await app.listen({ host: '0.0.0.0', port: cfg.port });
  console.log(`[controlplane] listening on :${cfg.port}`);

  const shutdown = (): void => {
    void app.close().then(() => db.close()).finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  for (let i = 0; i < 60 && !(await caddy.ready()); i++) await sleep(1000);
  try {
    await reconcile(provisioner);
  } catch (err) {
    console.error(`[reconcile] failed: ${err instanceof Error ? err.stack : String(err)}`);
  }

  setInterval(() => void repairRoutes(provisioner).catch((e: unknown) => console.error(`[routes] ${String(e)}`)), 30_000);
  setInterval(
    () => void registry.list().then((rows) => purgeAuditLogs(db, rows.filter((r) => r.status === 'ACTIVE').map((r) => r.ref))).catch((e: unknown) => console.error(`[audit] ${String(e)}`)),
    24 * 3600 * 1000,
  );
}

main().catch((err: unknown) => {
  console.error(`[controlplane] fatal: ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
