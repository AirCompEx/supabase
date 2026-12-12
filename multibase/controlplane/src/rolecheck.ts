import type { Db } from './db.js';
import { PROJECT_ROLE_RE } from './roles.js';

// Every project's dash_<ref> is a member of `postgres`, so whatever `postgres` is a member of, every project owner inherits.
// db/hardening.sql strips the stock memberships down to this set (measured on the image after the revokes, PostgreSQL 17):
// the shared API roles (kept, so the stock grants and Studio keep working) and supabase_privileged_role (stock, needed by the image).
// None of them may carry ADMIN OPTION. pg_read_all_data is NOT here: it reads the cluster-wide catalogs (pg_authid) and membership is
// not per database, so Studio's reads are granted to dash_<ref> inside its own database instead (roles.ts dashReadStatements).
export const POSTGRES_MEMBERSHIP_ALLOWLIST: readonly string[] = ['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_privileged_role'];

export interface Membership {
  role: string;
  admin: boolean;
}

// What is wrong with the memberships of `postgres`: a role outside the allowlist, or ADMIN OPTION on any role. Empty when fine.
export function unexpectedPostgresMemberships(rows: readonly Membership[], allow: readonly string[] = POSTGRES_MEMBERSHIP_ALLOWLIST): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (!allow.includes(r.role)) out.push(`member of ${r.role}`);
    else if (r.admin) out.push(`ADMIN OPTION on ${r.role}`);
  }
  return out;
}

// Logs a loud warning (never throws on a finding): a failed hardening statement or a new image role must be seen, but must not
// take the control plane down. A query failure is logged the same way.
export async function warnOnPostgresMemberships(db: Db, log: (msg: string) => void = (m) => console.error(m)): Promise<string[]> {
  try {
    const res = await db.admin.query<{ role: string; admin: boolean }>(
      `SELECT r.rolname AS role, a.admin_option AS admin FROM pg_auth_members a
         JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = 'postgres' ORDER BY 1`,
    );
    const bad = unexpectedPostgresMemberships(res.rows);
    if (bad.length > 0) {
      log(
        `[SECURITY WARNING] role "postgres" holds memberships outside the allowlist: ${bad.join('; ')}. Every project's dash_<ref> inherits them ` +
          'through SET ROLE postgres, so they reach across projects. Check db/hardening.sql ran, or extend the allowlist in controlplane/src/rolecheck.ts if the image added the role on purpose.',
      );
    }
    return bad;
  } catch (err) {
    log(`[SECURITY WARNING] could not verify the memberships of role "postgres": ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

// the stock roles project roles are members of (roles.ts projectRoles): walked too, so the first boot of an empty cluster is checked
export const PROJECT_PARENT_ROLES: readonly string[] = ['supabase_auth_admin', 'authenticator', 'supabase_storage_admin', 'supabase_realtime_admin', 'service_role', 'postgres'];

export interface ReachablePower {
  // the project (or parent) role the walk started from, and a role it is or is a member of, directly or not
  from: string;
  role: string;
  superuser: boolean;
  createrole: boolean;
  createdb: boolean;
  replication: boolean;
}

// One line per role that carries a cluster-wide power a project must not reach. The single accepted case: rt_<ref>'s own REPLICATION
// (Realtime's change capture reads the WAL). Another project reaching that rt_ role is still reported.
export function unexpectedRolePowers(rows: readonly ReachablePower[]): string[] {
  const found = new Map<string, string[]>();
  for (const r of rows) {
    const ownReplication = r.from === r.role && /^rt_[a-z]{10}$/.test(r.role);
    const powers = [r.superuser && 'superuser', r.createrole && 'createrole', r.createdb && 'createdb', r.replication && !ownReplication && 'replication'].filter(Boolean);
    if (powers.length === 0) continue;
    const key = `${r.role} (${powers.join(', ')})`;
    found.set(key, [...(found.get(key) ?? []), r.from]);
  }
  return [...found].map(([key, from]) => `${key} reachable from ${from.join(', ')}`);
}

// Like warnOnPostgresMemberships: loud, never fatal. Every membership is followed whatever its INHERIT/SET options: an ADMIN one can
// grant itself the rest.
export async function warnOnReachableRolePowers(db: Db, log: (msg: string) => void = (m) => console.error(m)): Promise<string[]> {
  try {
    const res = await db.admin.query<ReachablePower>(
      `WITH RECURSIVE reach AS (
         SELECT rolname AS "from", oid FROM pg_catalog.pg_roles WHERE rolname ~ $1 OR rolname = ANY($2::text[])
         UNION
         SELECT reach."from", a.roleid FROM reach JOIN pg_catalog.pg_auth_members a ON a.member = reach.oid
       )
       SELECT reach."from", r.rolname AS role, r.rolsuper AS superuser, r.rolcreaterole AS createrole, r.rolcreatedb AS createdb, r.rolreplication AS replication
       FROM reach JOIN pg_catalog.pg_roles r ON r.oid = reach.oid
       WHERE r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
       ORDER BY 2, 1`,
      [PROJECT_ROLE_RE, [...PROJECT_PARENT_ROLES]],
    );
    const bad = unexpectedRolePowers(res.rows);
    if (bad.length > 0) {
      log(`[SECURITY WARNING] project roles can reach cluster-wide powers: ${bad.join('; ')}. A project owner can use them against the whole cluster. Check db/hardening.sql ran and the role memberships.`);
    }
    return bad;
  } catch (err) {
    log(`[SECURITY WARNING] could not verify what project roles can reach: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
