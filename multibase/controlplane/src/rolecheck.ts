import type { Db } from './db.js';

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
