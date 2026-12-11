import type { Config } from './config.js';
import type { ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import { projectHost } from './containers.js';
import { httpCall } from './http.js';
import type { ProjectRow, Registry, Status } from './registry.js';
import { dbName } from './roles.js';
import { ident } from './sql.js';
import type { StorageAdmin } from './storage.js';

export interface ErasureResult {
  storage_objects: number;
  auth_user_deleted: boolean;
  auth_rows: number;
}

// Spec 5.3 per-user erasure, in order: Storage objects, GoTrue admin delete, rows GoTrue leaves behind.
export async function eraseUser(
  deps: { cfg: Config; db: Db; storage: StorageAdmin },
  row: ProjectRow,
  secrets: ProjectSecrets,
  userId: string,
): Promise<ErasureResult> {
  const database = dbName(row.ref);
  let storageObjects = 0;

  if (row.storage !== 'off') {
    const owned = await deps.db.asAdmin(database, (c) =>
      c.query<{ bucket_id: string; name: string }>('SELECT bucket_id, name FROM storage.objects WHERE owner_id = $1 OR owner::text = $1', [userId]),
    );
    const byBucket = new Map<string, string[]>();
    for (const o of owned.rows) byBucket.set(o.bucket_id, [...(byBucket.get(o.bucket_id) ?? []), o.name]);
    for (const [bucket, names] of byBucket) await deps.storage.deleteObjects(row.ref, secrets.service_role_key, bucket, names);
    storageObjects = owned.rowCount ?? 0;
    const left = await deps.db.asAdmin(database, (c) => c.query('SELECT 1 FROM storage.objects WHERE owner_id = $1 OR owner::text = $1', [userId]));
    if ((left.rowCount ?? 0) > 0) throw new Error('storage objects of the user remain after deletion');
  }

  // via Caddy on the control network: the host is built from the validated ref and the configured domain only
  const res = await httpCall({
    host: 'caddy',
    port: 80,
    method: 'DELETE',
    path: `/auth/v1/admin/users/${userId}`,
    headers: { host: projectHost(deps.cfg, row.ref), authorization: `Bearer ${secrets.service_role_key}` },
  });
  if (res.status !== 200 && res.status !== 404) throw new Error(`GoTrue delete user failed (${res.status}): ${res.body.slice(0, 200)}`);

  const authRows = await deps.db.asAdmin(database, async (c) => {
    let n = 0;
    const tables = await c.query<{ table_name: string }>("SELECT table_name FROM information_schema.columns WHERE table_schema = 'auth' AND column_name = 'user_id'");
    for (const t of tables.rows) {
      const r = await c.query(`DELETE FROM auth.${ident(t.table_name)} WHERE user_id::text = $1`, [userId]);
      n += r.rowCount ?? 0;
    }
    const audit = await c.query("DELETE FROM auth.audit_log_entries WHERE payload->>'actor_id' = $1 OR payload->'traits'->>'user_id' = $1", [userId]);
    return n + (audit.rowCount ?? 0);
  });

  return { storage_objects: storageObjects, auth_user_deleted: res.status === 200, auth_rows: authRows };
}

// Statuses whose database exists (and only needs a connection, not containers): paused projects keep audit entries too.
const HAS_DATABASE: readonly Status[] = ['ACTIVE', 'PAUSED', 'PAUSING', 'RESUMING'];
export const auditPurgeRefs = (rows: ProjectRow[]): string[] => rows.filter((r) => HAS_DATABASE.includes(r.status)).map((r) => r.ref);

export async function runAuditPurge(registry: Pick<Registry, 'list'>, db: Db): Promise<void> {
  await purgeAuditLogs(db, auditPurgeRefs(await registry.list()));
}

// Spec 5.3 / personal data item 3: audit-log entries older than 90 days are purged.
export async function purgeAuditLogs(db: Db, refs: string[]): Promise<void> {
  for (const ref of refs) {
    try {
      await db.asAdmin(dbName(ref), (c) => c.query("DELETE FROM auth.audit_log_entries WHERE created_at < now() - interval '90 days'"));
    } catch (err) {
      console.error(`[audit-purge] ${ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
