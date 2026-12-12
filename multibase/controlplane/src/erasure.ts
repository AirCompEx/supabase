import type pg from 'pg';
import type { Config } from './config.js';
import type { ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import { projectHost } from './containers.js';
import { httpCall } from './http.js';
import type { ProjectRow, Registry } from './registry.js';
import { dbName } from './roles.js';
import { ident } from './sql.js';
import type { StorageAdmin } from './storage.js';
import type { StorageFiles } from './storage-files.js';

export interface ErasureResult {
  storage_objects: number;
  auth_user_deleted: boolean;
  auth_rows: number;
  // Unfinished resumable uploads of the project that could not be attributed to anyone, so may include this user's: they are gone by
  // `removed_by`. null: there are none.
  unattributed_uploads: { count: number; removed_by: string } | null;
}

// S3 multipart uploads are recorded with their owner (the upload and each part). Removing the records (parts cascade) makes the upload
// unfinishable and lets its bucket be deleted; the files are StorageFiles'. Without an owner: every pending upload of the project.
// Returns the upload ids.
export async function removeMultipartRecords(db: Db, ref: string, secrets: ProjectSecrets, ownerId?: string): Promise<string[]> {
  return asService(db, ref, secrets, 'stor', 'erasure', async (c: pg.Client) => {
    // made by Storage's own migrations: absent until it first served the project
    if (!(await c.query<{ ok: boolean }>("SELECT to_regclass('storage.s3_multipart_uploads') IS NOT NULL AS ok")).rows[0]?.ok) return [];
    const where = ownerId === undefined ? '' : ' WHERE u.owner_id = $1 OR EXISTS (SELECT 1 FROM storage.s3_multipart_uploads_parts p WHERE p.upload_id = u.id AND p.owner_id = $1)';
    const params = ownerId === undefined ? [] : [ownerId];
    const removed = await c.query<{ id: string }>(`DELETE FROM storage.s3_multipart_uploads u${where} RETURNING u.id`, params);
    const left = await c.query(`SELECT 1 FROM storage.s3_multipart_uploads u${where} LIMIT 1`, params);
    if ((left.rowCount ?? 0) > 0) throw new Error('pending multipart uploads remain after deletion');
    return removed.rows.map((r) => r.id);
  });
}

// Auth tables whose foreign key to auth.users is ON DELETE SET NULL / SET DEFAULT (today auth.scim_users). Once GoTrue deletes the user
// such a row keeps its personal data (user_name, resource, ...) but loses the user_id that finds it, so it is removed BEFORE the delete.
// Read from the catalog, not listed by name: a newer GoTrue that adds another such table is covered without a code change.
const NULLING_FKS_SQL = `
  SELECT cl.relname AS table_name, a.attname AS column_name
  FROM pg_catalog.pg_constraint k
  JOIN pg_catalog.pg_class cl ON cl.oid = k.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'auth'
  JOIN pg_catalog.pg_class rt ON rt.oid = k.confrelid
  JOIN pg_catalog.pg_namespace rn ON rn.oid = rt.relnamespace AND rn.nspname = 'auth' AND rt.relname = 'users'
  JOIN pg_catalog.pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
  WHERE k.contype = 'f' AND k.confdeltype IN ('n', 'd')`;

// pg_catalog, not information_schema.columns: that view hides columns the role has no privilege on, and a table left out would keep the
// user's rows silently. A listed table the role cannot delete from makes the DELETE, and so the erasure, fail.
const USER_ID_TABLES_SQL = `
  SELECT c.relname AS table_name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'auth'
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'user_id' AND NOT a.attisdropped
  WHERE c.relkind IN ('r', 'p', 'f') AND NOT c.relispartition`;

const OWNED_SQL = 'SELECT bucket_id, name FROM storage.objects WHERE owner_id = $1 OR owner::text = $1';
const AUDIT_OF_USER = "FROM auth.audit_log_entries WHERE payload->>'actor_id' = $1 OR payload->'traits'->>'user_id' = $1";

// Triggers on auth.* and storage.objects are the project owner's code, so these statements run on a session LOGGED IN as the project's own
// service role: whatever a trigger does (RESET ROLE included) stays inside that project. row_security=off turns a row filter someone
// added into an error instead of rows that silently do not match; the timeouts keep a stalling trigger from holding the caller.
function asService<T>(db: Db, ref: string, secrets: ProjectSecrets, service: 'auth' | 'stor', purpose: string, fn: Parameters<Db['withClient']>[3]): Promise<T> {
  return db.withClient(`${service}_${ref}`, secrets.passwords[service], dbName(ref), fn as (c: pg.Client) => Promise<T>, {
    application_name: `multibase-${purpose}`,
    options: '-c row_security=off -c statement_timeout=300000',
    query_timeout: 310_000,
  });
}

// Spec 5.3 per-user erasure, in order: Storage objects, rows that GoTrue's delete would orphan, GoTrue admin delete, a second Storage
// pass (the user's JWT stays valid until it expires, so an upload can land between the first pass and the delete), rows GoTrue leaves.
// A trigger can make a DELETE do nothing or put rows back, so every step ends by looking again and fails if the user's rows are there.
export async function eraseUser(
  deps: { cfg: Config; db: Db; storage: StorageAdmin; storageFiles: StorageFiles },
  row: ProjectRow,
  secrets: ProjectSecrets,
  rawUserId: string,
): Promise<ErasureResult> {
  // Postgres renders uuids in lower case and every comparison below is on text: an upper-case id would match nothing, while GoTrue
  // (which parses the uuid) would still delete the account and the call would report success. The route normalises too.
  const userId = rawUserId.toLowerCase();
  const asAuth = <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => asService(deps.db, row.ref, secrets, 'auth', 'erasure', fn);
  const asStor = <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => asService(deps.db, row.ref, secrets, 'stor', 'erasure', fn);

  const multipart = new Set<string>();
  // Lists the user's objects, deletes them through the Storage API (so the files go too) and fails unless none is left.
  const purgeObjects = async (): Promise<number> => {
    for (const id of await removeMultipartRecords(deps.db, row.ref, secrets, userId)) multipart.add(id);
    // every id so far, again in the second pass: a part that was being written while its record went
    await deps.storageFiles.removeMultipartUploads(row.ref, multipart);
    const owned = await asStor((c) => c.query<{ bucket_id: string; name: string }>(OWNED_SQL, [userId]));
    const byBucket = new Map<string, string[]>();
    for (const o of owned.rows) byBucket.set(o.bucket_id, [...(byBucket.get(o.bucket_id) ?? []), o.name]);
    for (const [bucket, names] of byBucket) await deps.storage.deleteObjects(row.ref, secrets.service_role_key, bucket, names);
    const left = await asStor((c) => c.query(OWNED_SQL, [userId]));
    if ((left.rowCount ?? 0) > 0) throw new Error('storage objects of the user remain after deletion');
    return owned.rowCount ?? 0;
  };

  let storageObjects = 0;
  if (row.storage !== 'off') storageObjects += await purgeObjects();

  // rows that lose their user_id when GoTrue deletes the user; checked now, because afterwards nothing finds them
  let authRows = await asAuth(async (c) => {
    let n = 0;
    const tables = (await c.query<{ table_name: string; column_name: string }>(NULLING_FKS_SQL)).rows;
    for (const t of tables) {
      const r = await c.query(`DELETE FROM auth.${ident(t.table_name)} WHERE ${ident(t.column_name)}::text = $1`, [userId]);
      n += r.rowCount ?? 0;
    }
    for (const t of tables) {
      const left = await c.query(`SELECT 1 FROM auth.${ident(t.table_name)} WHERE ${ident(t.column_name)}::text = $1 LIMIT 1`, [userId]);
      if ((left.rowCount ?? 0) > 0) throw new Error(`rows of the user remain in auth.${t.table_name} after deletion`);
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

  let unattributed: ErasureResult['unattributed_uploads'] = null;
  if (row.storage !== 'off') {
    // objects uploaded with the still-valid JWT since the first pass
    storageObjects += await purgeObjects();
    // Storage keeps a resumable upload's sidecar (object name, type) after the object is gone, whoever deleted it
    await deps.storageFiles.removeStaleSidecars(row.ref);
    // An unfinished resumable upload records no user. The expired ones nobody can resume, so they go; the others may be another
    // user's upload in progress, so they stay until they expire and the hourly sweep takes them. Reported, not hidden.
    const left = await deps.storageFiles.removeExpiredUploads(row.ref);
    if (left.pending > 0 && left.goneBy) unattributed = { count: left.pending, removed_by: left.goneBy.toISOString() };
  }

  authRows += await asAuth(async (c) => {
    let n = 0;
    const tables = (await c.query<{ table_name: string }>(USER_ID_TABLES_SQL)).rows;
    for (const t of tables) {
      const r = await c.query(`DELETE FROM auth.${ident(t.table_name)} WHERE user_id::text = $1`, [userId]);
      n += r.rowCount ?? 0;
    }
    const audit = await c.query(`DELETE ${AUDIT_OF_USER}`, [userId]);

    // only after every delete, so a row one of them put back into an earlier table is seen
    const left: string[] = [];
    for (const t of tables) {
      const r = await c.query(`SELECT 1 FROM auth.${ident(t.table_name)} WHERE user_id::text = $1 LIMIT 1`, [userId]);
      if ((r.rowCount ?? 0) > 0) left.push(t.table_name);
    }
    if (((await c.query(`SELECT 1 ${AUDIT_OF_USER} LIMIT 1`, [userId])).rowCount ?? 0) > 0) left.push('audit_log_entries');
    if (((await c.query('SELECT 1 FROM auth.users WHERE id::text = $1', [userId])).rowCount ?? 0) > 0) left.push('users');
    if (left.length > 0) throw new Error(`rows of the user remain after erasure in auth: ${left.join(', ')}`);
    return n + (audit.rowCount ?? 0);
  });

  return { storage_objects: storageObjects, auth_user_deleted: res.status === 200, auth_rows: authRows, unattributed_uploads: unattributed };
}

export async function runAuditPurge(registry: Pick<Registry, 'list' | 'secretsOf'>, db: Db): Promise<void> {
  await purgeAuditLogs(db, registry, await registry.list());
}

// Spec 5.3 / personal data item 3: audit-log entries older than 90 days are purged. Every row may own app_<ref> (a paused project keeps
// its audit entries, a failed rollback can leave the database), so all are tried; one without an open database is skipped.
export async function purgeAuditLogs(db: Db, registry: Pick<Registry, 'secretsOf'>, rows: ProjectRow[]): Promise<void> {
  for (const row of rows) {
    const ref = row.ref;
    try {
      // asked first: a rolled-back create has no roles either, so connecting would fail on the password and not say "no database"
      const open = await db.admin.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1 AND datallowconn', [dbName(ref)]);
      if ((open.rowCount ?? 0) === 0) {
        console.log(`[audit-purge] ${ref}: skipped, database not available`);
        continue;
      }
      await asService(db, ref, registry.secretsOf(row), 'auth', 'audit-purge', async (c) => {
        // one fixed cutoff, so a row that turns 90 days old between the two statements is not reported as left over
        const cutoff = (await c.query<{ cutoff: string }>("SELECT (pg_catalog.now() - interval '90 days')::text AS cutoff")).rows[0]!.cutoff;
        await c.query('DELETE FROM auth.audit_log_entries WHERE created_at < $1', [cutoff]);
        const left = await c.query('SELECT 1 FROM auth.audit_log_entries WHERE created_at < $1 LIMIT 1', [cutoff]);
        if ((left.rowCount ?? 0) > 0) throw new Error('audit entries older than 90 days remain after deletion');
      });
    } catch (err) {
      console.error(`[audit-purge] ${ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
