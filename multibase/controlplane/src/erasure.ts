import type { Config } from './config.js';
import type { ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import { projectHost } from './containers.js';
import { httpCall } from './http.js';
import type { ProjectRow, Registry } from './registry.js';
import { dbName } from './roles.js';
import { ident } from './sql.js';
import type { StorageAdmin } from './storage.js';

export interface ErasureResult {
  storage_objects: number;
  auth_user_deleted: boolean;
  auth_rows: number;
}

// Auth tables whose foreign key to auth.users is ON DELETE SET NULL / SET DEFAULT (today auth.scim_users). Once GoTrue deletes the user
// such a row keeps its personal data (user_name, resource, ...) but loses the user_id that finds it, so it is removed BEFORE the delete.
// Read from the catalog, not listed by name: a newer GoTrue that adds another such table is covered without a code change.
const NULLING_FKS_SQL = `
  SELECT cl.relname AS table_name, a.attname AS column_name
  FROM pg_constraint k
  JOIN pg_class cl ON cl.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'auth'
  JOIN pg_class rt ON rt.oid = k.confrelid
  JOIN pg_namespace rn ON rn.oid = rt.relnamespace AND rn.nspname = 'auth' AND rt.relname = 'users'
  JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
  WHERE k.contype = 'f' AND k.confdeltype IN ('n', 'd')`;

const OWNED_SQL = 'SELECT bucket_id, name FROM storage.objects WHERE owner_id = $1 OR owner::text = $1';

// Spec 5.3 per-user erasure, in order: Storage objects, rows that GoTrue's delete would orphan, GoTrue admin delete, a second Storage
// pass (the user's JWT stays valid until it expires, so an upload can land between the first pass and the delete), rows GoTrue leaves.
export async function eraseUser(
  deps: { cfg: Config; db: Db; storage: StorageAdmin },
  row: ProjectRow,
  secrets: ProjectSecrets,
  rawUserId: string,
): Promise<ErasureResult> {
  // Postgres renders uuids in lower case and every comparison below is on text: an upper-case id would match nothing, while GoTrue
  // (which parses the uuid) would still delete the account and the call would report success. The route normalises too.
  const userId = rawUserId.toLowerCase();
  const database = dbName(row.ref);

  // Lists the user's objects, deletes them through the Storage API (so the files go too) and fails unless none is left.
  const purgeObjects = async (): Promise<number> => {
    const owned = await deps.db.asAdmin(database, (c) => c.query<{ bucket_id: string; name: string }>(OWNED_SQL, [userId]));
    const byBucket = new Map<string, string[]>();
    for (const o of owned.rows) byBucket.set(o.bucket_id, [...(byBucket.get(o.bucket_id) ?? []), o.name]);
    for (const [bucket, names] of byBucket) await deps.storage.deleteObjects(row.ref, secrets.service_role_key, bucket, names);
    const left = await deps.db.asAdmin(database, (c) => c.query(OWNED_SQL, [userId]));
    if ((left.rowCount ?? 0) > 0) throw new Error('storage objects of the user remain after deletion');
    return owned.rowCount ?? 0;
  };

  let storageObjects = 0;
  if (row.storage !== 'off') storageObjects += await purgeObjects();

  // rows that lose their user_id when GoTrue deletes the user
  let authRows = await deps.db.asAdmin(database, async (c) => {
    let n = 0;
    for (const t of (await c.query<{ table_name: string; column_name: string }>(NULLING_FKS_SQL)).rows) {
      const r = await c.query(`DELETE FROM auth.${ident(t.table_name)} WHERE ${ident(t.column_name)}::text = $1`, [userId]);
      n += r.rowCount ?? 0;
    }
    return n;
  });

  // via Caddy on the control network: the host is built from the validated ref and the configured domain only
  const res = await httpCall({
    host: 'caddy',
    port: 80,
    method: 'DELETE',
    path: `/auth/v1/admin/users/${userId}`,
    headers: { host: projectHost(deps.cfg, row.ref), authorization: `Bearer ${secrets.service_role_key}` },
  });
  if (res.status !== 200 && res.status !== 404) throw new Error(`GoTrue delete user failed (${res.status}): ${res.body.slice(0, 200)}`);

  // objects uploaded with the still-valid JWT since the first pass
  if (row.storage !== 'off') storageObjects += await purgeObjects();

  authRows += await deps.db.asAdmin(database, async (c) => {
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

// Every row may own app_<ref>: a paused project keeps its audit entries, and a FAILED create whose rollback itself failed (or a
// CREATING / DELETING one) can still have the database. A row whose database is really gone is skipped quietly (purgeAuditLogs).
export const auditPurgeRefs = (rows: Pick<ProjectRow, 'ref'>[]): string[] => rows.map((r) => r.ref);

export async function runAuditPurge(registry: Pick<Registry, 'list'>, db: Db): Promise<void> {
  await purgeAuditLogs(db, auditPurgeRefs(await registry.list()));
}

// Spec 5.3 / personal data item 3: audit-log entries older than 90 days are purged.
export async function purgeAuditLogs(db: Db, refs: string[]): Promise<void> {
  for (const ref of refs) {
    try {
      await db.asAdmin(dbName(ref), (c) => c.query("DELETE FROM auth.audit_log_entries WHERE created_at < now() - interval '90 days'"));
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : String(err);
      // 3D000: no such database (a failed create that rolled back cleanly); 55000: closed to connections while a create is still building it
      if (code === '3D000' || code === '55000') console.log(`[audit-purge] ${ref}: skipped, database not available (${message})`);
      else console.error(`[audit-purge] ${ref}: ${message}`);
    }
  }
}
