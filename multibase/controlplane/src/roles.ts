import type { ProjectSecrets } from './crypto.js';
import { ident, lit } from './sql.js';

export interface ServiceFlags {
  storage: boolean;
  realtime: boolean;
  functions: boolean;
}

export interface RoleSpec {
  name: string;
  password: string;
  // stock role this project role is a member of (spec 5.5 table)
  parent: string;
  // Realtime's CDC reads the WAL
  replication?: boolean;
  // statements run after the grants, e.g. parameter privileges the migrations or the service need
  after?: string[];
}

export const dbName = (ref: string): string => `app_${ref}`;

export function projectRoles(ref: string, secrets: ProjectSecrets, flags: ServiceFlags): RoleSpec[] {
  const roles: RoleSpec[] = [
    { name: `auth_${ref}`, password: secrets.passwords.auth, parent: 'supabase_auth_admin' },
    { name: `pgrst_${ref}`, password: secrets.passwords.pgrst, parent: 'authenticator' },
  ];
  if (flags.storage) roles.push({ name: `stor_${ref}`, password: secrets.passwords.stor, parent: 'supabase_storage_admin' });
  if (flags.realtime) {
    roles.push({
      name: `rt_${ref}`,
      password: secrets.passwords.rt,
      parent: 'supabase_realtime_admin',
      replication: true,
      after: [`GRANT SET ON PARAMETER log_min_messages TO ${ident(`rt_${ref}`)}`],
    });
  }
  return roles;
}

// every login role a project can ever own, whatever its flags, used to drop them all
export const allRoleNames = (ref: string): string[] => ['auth', 'pgrst', 'stor', 'rt', 'fn', 'dash'].map((p) => `${p}_${ref}`);

// GUCs whose stored value is a list that must be written back verbatim, not as one quoted string
const LIST_GUCS = new Set(['search_path', 'session_preload_libraries', 'local_preload_libraries', 'shared_preload_libraries', 'temp_tablespaces']);
const SAFE_VALUE = /^[A-Za-z0-9_$",. -]+$/;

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
  const attrs = `LOGIN${spec.replication ? ' REPLICATION' : ''} PASSWORD ${lit(spec.password)}`;
  return [
    exists ? `ALTER ROLE ${role} ${attrs}` : `CREATE ROLE ${role} ${attrs}`,
    `GRANT ${ident(spec.parent)} TO ${role} WITH INHERIT TRUE, SET TRUE`,
    ...parentSettings.map((s) => settingStatement(spec.name, s)),
    ...(spec.after ?? []),
  ];
}

export function connectStatements(database: string, roles: RoleSpec[]): string[] {
  return [
    `REVOKE CONNECT ON DATABASE ${ident(database)} FROM PUBLIC`,
    ...roles.map((r) => `GRANT CONNECT ON DATABASE ${ident(database)} TO ${ident(r.name)}`),
  ];
}
