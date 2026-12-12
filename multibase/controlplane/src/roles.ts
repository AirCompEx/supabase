import type { ProjectSecrets } from './crypto.js';
import { ident, lit } from './sql.js';

export interface ServiceFlags {
  storage: boolean;
  realtime: boolean;
  functions: boolean;
  pooler?: boolean;
}

export interface RoleSpec {
  name: string;
  password: string;
  // stock role this project role is a member of (spec 5.5 table)
  parent: string;
  // per-role cap on concurrent sessions, so N projects cannot exhaust max_connections (budget in docs/measurements.md)
  connLimit: number;
  // Realtime's CDC reads the WAL
  replication?: boolean;
  // statements run after the grants, e.g. parameter privileges the migrations or the service need
  after?: string[];
}

export const dbName = (ref: string): string => `app_${ref}`;

export function projectRoles(ref: string, secrets: ProjectSecrets, flags: ServiceFlags): RoleSpec[] {
  const roles: RoleSpec[] = [
    { name: `auth_${ref}`, password: secrets.passwords.auth, parent: 'supabase_auth_admin', connLimit: LIMITS.auth },
    { name: `pgrst_${ref}`, password: secrets.passwords.pgrst, parent: 'authenticator', connLimit: LIMITS.pgrst },
  ];
  if (flags.storage) roles.push({ name: `stor_${ref}`, password: secrets.passwords.stor, parent: 'supabase_storage_admin', connLimit: LIMITS.stor });
  if (flags.realtime) {
    roles.push({
      name: `rt_${ref}`,
      password: secrets.passwords.rt,
      parent: 'supabase_realtime_admin',
      connLimit: LIMITS.rt,
      replication: true,
      after: [`GRANT SET ON PARAMETER log_min_messages TO ${ident(`rt_${ref}`)}`],
    });
  }
  // Edge Functions: service_role only, never postgres (spec 5.5)
  if (flags.functions) roles.push({ name: `fn_${ref}`, password: secrets.passwords.fn, parent: 'service_role', connLimit: LIMITS.fn });
  // The owner's own apps, through the pooler: a project-scoped login with service_role's rights (server-side use; it bypasses RLS like the service key)
  if (flags.pooler) roles.push({ name: `pool_${ref}`, password: secrets.passwords.pool, parent: 'service_role', connLimit: LIMITS.pool });
  // Studio's SQL and table editors, through the shared pg-meta: a member of postgres (not a superuser, spec 5.5). The control plane
  // mints its connection string per request; Studio and meta never store it. Full access to this project's database by design.
  roles.push({ name: `dash_${ref}`, password: secrets.passwords.dash, parent: 'postgres', connLimit: LIMITS.dash });
  return roles;
}

// Session caps per login role (budget: docs/measurements.md). PostgREST holds PGRST_DB_POOL=5 plus its schema-cache and health sessions.
export const LIMITS = { auth: 8, pgrst: 10, stor: 10, rt: 12, fn: 4, pool: 10, dash: 15 } as const;

// every login role a project can ever own, whatever its flags, used to drop them all
export const allRoleNames = (ref: string): string[] => ['auth', 'pgrst', 'stor', 'rt', 'fn', 'dash', 'pool'].map((p) => `${p}_${ref}`);
export const PROJECT_ROLE_RE = '^(auth|pgrst|stor|rt|fn|dash|pool)_[a-z]{10}$';

// GUCs whose stored value is a list that must be written back verbatim, not as one quoted string
const LIST_GUCS = new Set(['search_path', 'session_preload_libraries', 'local_preload_libraries', 'shared_preload_libraries', 'temp_tablespaces']);
// the backslash is there because the stock image stores postgres's search_path as `"\$user", public, extensions` (a shell-escaped
// dollar that reached the catalog); it is copied as stored, and a backslash is not an escape inside a quoted identifier
const SAFE_VALUE = /^[A-Za-z0-9_$",.\\ -]+$/;

// "name=value" entries as stored in pg_db_role_setting.setconfig
export function settingStatement(role: string, entry: string): string {
  const eq = entry.indexOf('=');
  if (eq <= 0) throw new Error(`unexpected role setting ${JSON.stringify(entry)}`);
  const name = entry.slice(0, eq);
  const value = entry.slice(eq + 1);
  if (!/^[a-z_][a-z0-9_.]*$/.test(name)) throw new Error(`unexpected setting name ${JSON.stringify(name)}`);
  if (LIST_GUCS.has(name)) {
    if (!SAFE_VALUE.test(value)) throw new Error(`unexpected list value for ${name}`);
    return `ALTER ROLE ${ident(role)} SET ${name} TO ${value}`;
  }
  return `ALTER ROLE ${ident(role)} SET ${name} TO ${lit(value)}`;
}

export function createRoleStatements(spec: RoleSpec, exists: boolean, parentSettings: string[]): string[] {
  const role = ident(spec.name);
  const attrs = `LOGIN${spec.replication ? ' REPLICATION' : ''} CONNECTION LIMIT ${Math.trunc(spec.connLimit)} PASSWORD ${lit(spec.password)}`;
  return [
    exists ? `ALTER ROLE ${role} ${attrs}` : `CREATE ROLE ${role} ${attrs}`,
    `GRANT ${ident(spec.parent)} TO ${role} WITH INHERIT TRUE, SET TRUE`,
    ...parentSettings.map((s) => settingStatement(spec.name, s)),
    ...(spec.after ?? []),
  ];
}

// The schemas Studio's table editor lists. Whichever of these exist in a project database get the read grants below.
export const STUDIO_SCHEMAS = ['public', 'auth', 'storage', 'extensions', 'realtime'] as const;

// Studio reads through dash_<ref> (a member of `postgres`). `postgres` used to hold pg_read_all_data for that, which also reads the
// cluster-wide catalogs (pg_authid: every project's password verifiers), so db/hardening.sql revokes it. What the table editor needs is
// granted here instead, to dash_<ref> alone and inside ITS OWN database: USAGE on the schemas, SELECT on their tables and sequences, and
// default privileges so objects the services create later (a GoTrue/Storage/Realtime migration after an image upgrade, a table made
// through the pooler) stay readable. Nothing here is cluster-wide. Run as the superuser, inside the project database; idempotent.
// `present`: the schemas that exist in that database (GRANT ... ON SCHEMA of a missing one would fail).
export function dashReadStatements(ref: string, flags: ServiceFlags, present: readonly string[]): string[] {
  const dash = ident(`dash_${ref}`);
  // who creates objects in each schema: the services' stock roles and this project's own login roles (their migrations run as them,
  // so they own what they create, and an owner's default privileges are the ones that apply)
  const creators: Record<(typeof STUDIO_SCHEMAS)[number], string[]> = {
    public: [...(flags.pooler ? [`pool_${ref}`] : []), 'supabase_admin'],
    auth: [`auth_${ref}`, 'supabase_auth_admin', 'supabase_admin'],
    storage: [...(flags.storage ? [`stor_${ref}`] : []), 'supabase_storage_admin', 'supabase_admin'],
    extensions: ['supabase_admin'],
    realtime: [...(flags.realtime ? [`rt_${ref}`] : []), 'supabase_realtime_admin', 'supabase_admin'],
  };
  const out: string[] = [];
  for (const schema of STUDIO_SCHEMAS) {
    if (!present.includes(schema)) continue;
    const s = ident(schema);
    out.push(`GRANT USAGE ON SCHEMA ${s} TO ${dash}`, `GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO ${dash}`, `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${dash}`);
    for (const creator of creators[schema]) {
      const c = ident(creator);
      out.push(
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${c} IN SCHEMA ${s} GRANT SELECT ON TABLES TO ${dash}`,
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${c} IN SCHEMA ${s} GRANT USAGE, SELECT ON SEQUENCES TO ${dash}`,
      );
    }
  }
  return out;
}

// `extra`: stock roles that need CONNECT too (pgbouncer, for Supavisor's auth_query, when the project has a pooler tenant)
export function connectStatements(database: string, roles: RoleSpec[], extra: string[] = []): string[] {
  return [
    `REVOKE CONNECT ON DATABASE ${ident(database)} FROM PUBLIC`,
    ...[...roles.map((r) => r.name), ...extra].map((name) => `GRANT CONNECT ON DATABASE ${ident(database)} TO ${ident(name)}`),
  ];
}
