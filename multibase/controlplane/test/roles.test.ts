import { describe, expect, it } from 'vitest';
import { newProjectSecrets } from '../src/crypto.js';
import { allRoleNames, connectStatements, createRoleStatements, dashReadStatements, PROJECT_ROLE_RE, projectRoles, settingStatement, STUDIO_SCHEMAS } from '../src/roles.js';
import { ident, readSqlStatements } from '../src/sql.js';

const ref = 'abcdefghij';

describe('project roles (spec 5.5)', () => {
  it('creates auth, pgrst and dash roles, plus stor only with storage', () => {
    const s = newProjectSecrets();
    expect(projectRoles(ref, s, { storage: false, realtime: false, functions: false }).map((r) => r.name)).toEqual([`auth_${ref}`, `pgrst_${ref}`, `dash_${ref}`]);
    expect(projectRoles(ref, s, { storage: true, realtime: false, functions: false }).map((r) => [r.name, r.parent])).toContainEqual([`stor_${ref}`, 'supabase_storage_admin']);
  });

  it('never grants a superuser as parent; postgres only to dash_<ref>', () => {
    const roles = projectRoles(ref, newProjectSecrets(), { storage: true, realtime: true, functions: true, pooler: true });
    for (const r of roles) expect(r.parent).not.toBe('supabase_admin');
    expect(roles.filter((r) => r.parent === 'postgres').map((r) => r.name)).toEqual([`dash_${ref}`]);
  });

  it('dash_<ref>: LOGIN member of postgres with INHERIT and SET, postgres role settings copied, connection cap, CONNECT granted', () => {
    const secrets = newProjectSecrets();
    const roles = projectRoles(ref, secrets, { storage: false, realtime: false, functions: false });
    const dash = roles.find((r) => r.name === `dash_${ref}`)!;
    expect(dash.password).toBe(secrets.passwords.dash);
    expect(dash.connLimit).toBeGreaterThan(0);
    const stmts = createRoleStatements(dash, false, ['search_path="$user", public, extensions']);
    expect(stmts[0]).toMatch(/^CREATE ROLE "dash_abcdefghij" LOGIN CONNECTION LIMIT \d+ PASSWORD '/);
    expect(stmts[1]).toBe('GRANT "postgres" TO "dash_abcdefghij" WITH INHERIT TRUE, SET TRUE');
    expect(stmts).toContain('ALTER ROLE "dash_abcdefghij" SET search_path TO "$user", public, extensions');
    expect(connectStatements(`app_${ref}`, roles)).toContain(`GRANT CONNECT ON DATABASE "app_${ref}" TO "dash_${ref}"`);
    expect(allRoleNames(ref)).toContain(`dash_${ref}`);
    expect(PROJECT_ROLE_RE).toContain('dash');
  });

  it('grants the parent with INHERIT and SET and copies settings', () => {
    const [spec] = projectRoles(ref, newProjectSecrets(), { storage: false, realtime: false, functions: false });
    const stmts = createRoleStatements(spec!, false, ['search_path=auth', 'log_statement=none']);
    expect(stmts[0]).toMatch(/^CREATE ROLE "auth_abcdefghij" LOGIN CONNECTION LIMIT 8 PASSWORD '/);
    expect(stmts[1]).toBe('GRANT "supabase_auth_admin" TO "auth_abcdefghij" WITH INHERIT TRUE, SET TRUE');
    expect(stmts).toContain('ALTER ROLE "auth_abcdefghij" SET search_path TO auth');
    expect(stmts).toContain(`ALTER ROLE "auth_abcdefghij" SET log_statement TO 'none'`);
  });

  it('uses ALTER ROLE when the role already exists (idempotent create)', () => {
    const [spec] = projectRoles(ref, newProjectSecrets(), { storage: false, realtime: false, functions: false });
    expect(createRoleStatements(spec!, true, [])[0]).toMatch(/^ALTER ROLE/);
  });

  it('writes list-valued stock settings back verbatim', () => {
    expect(settingStatement(`pgrst_${ref}`, 'session_preload_libraries=supautils, safeupdate')).toBe(`ALTER ROLE "pgrst_${ref}" SET session_preload_libraries TO supautils, safeupdate`);
    expect(settingStatement(`pgrst_${ref}`, 'search_path="$user", public, extensions')).toContain('TO "$user", public, extensions');
    // what the stock image really stores for postgres (measured 2026-12-11): a literal backslash before the dollar
    expect(settingStatement(`dash_${ref}`, 'search_path="\\$user", public, extensions')).toBe(`ALTER ROLE "dash_${ref}" SET search_path TO "\\$user", public, extensions`);
    expect(() => settingStatement(`pgrst_${ref}`, 'search_path=x; drop table y')).toThrow();
  });

  it('revokes CONNECT from PUBLIC and grants it only to the project roles', () => {
    const roles = projectRoles(ref, newProjectSecrets(), { storage: true, realtime: false, functions: false });
    const stmts = connectStatements(`app_${ref}`, roles);
    expect(stmts[0]).toBe(`REVOKE CONNECT ON DATABASE "app_${ref}" FROM PUBLIC`);
    expect(stmts.slice(1)).toHaveLength(roles.length);
  });

  it('lists every role a project may own for deletion', () => {
    expect(allRoleNames(ref)).toContain(`stor_${ref}`);
    expect(allRoleNames(ref)).toContain(`pool_${ref}`);
  });

  it('pool_ and fn_ roles are members of service_role only, never postgres, and every role has a connection cap', () => {
    const roles = projectRoles(ref, newProjectSecrets(), { storage: true, realtime: true, functions: true, pooler: true });
    const byName = Object.fromEntries(roles.map((r) => [r.name, r]));
    expect(byName[`pool_${ref}`]?.parent).toBe('service_role');
    expect(byName[`fn_${ref}`]?.parent).toBe('service_role');
    for (const r of roles) expect(r.connLimit).toBeGreaterThan(0);
  });

  it('grants CONNECT to pgbouncer (auth_query) only when asked', () => {
    const roles = projectRoles(ref, newProjectSecrets(), { storage: false, realtime: false, functions: false, pooler: true });
    expect(connectStatements(`app_${ref}`, roles, ['pgbouncer'])).toContain(`GRANT CONNECT ON DATABASE "app_${ref}" TO "pgbouncer"`);
    expect(connectStatements(`app_${ref}`, roles).join('\n')).not.toContain('pgbouncer');
  });

  it('refuses identifiers that could carry SQL', () => {
    expect(() => ident('app_x"; drop database y; --')).toThrow();
  });
});

describe('db/ SQL files', () => {
  it('parses the template recipe into its four statements, in order', () => {
    const stmts = readSqlStatements(new URL('../../db/template.sql', import.meta.url));
    expect(stmts).toHaveLength(4);
    expect(stmts[2]).toBe('CREATE DATABASE multibase_template TEMPLATE postgres');
    expect(stmts[3]).toMatch(/ALLOW_CONNECTIONS false IS_TEMPLATE true/);
  });

  it('makes the seven stock login roles NOLOGIN and keeps supabase_admin and pgbouncer', () => {
    const stmts = readSqlStatements(new URL('../../db/hardening.sql', import.meta.url));
    expect(stmts.filter((s) => /NOLOGIN$/.test(s))).toHaveLength(7);
    expect(stmts.join('\n')).not.toMatch(/supabase_admin|pgbouncer/);
  });

  // dash_<ref> is a member of postgres: whatever postgres can do cluster-wide, every project owner can do to the other projects
  it('strips postgres of the cluster-wide powers its dash_<ref> members inherit through SET ROLE', () => {
    const stmts = readSqlStatements(new URL('../../db/hardening.sql', import.meta.url));
    expect(stmts).toContain('REVOKE pg_signal_backend FROM postgres CASCADE');
    expect(stmts).toContain('ALTER ROLE postgres NOCREATEDB NOCREATEROLE NOREPLICATION');
  });

  it('declares the registry exactly as spec 5.3 with RLS enabled and no policy', () => {
    const sql = readSqlStatements(new URL('../../db/registry.sql', import.meta.url)).join('\n');
    expect(sql).toMatch(/ref\s+text PRIMARY KEY CHECK \(ref ~ '\^\[a-z\]\{10\}\$'\)/);
    expect(sql).toMatch(/pooler\s+text NOT NULL CHECK \(pooler\s+IN \('off','shared'\)\)/);
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/);
    expect(sql).not.toMatch(/CREATE POLICY|FORCE ROW/);
  });
});

describe('dashReadStatements: what Studio reads, granted to dash_<ref> inside its own database (pg_read_all_data is revoked cluster-wide)', () => {
  const all = { storage: true, realtime: true, functions: true, pooler: true };
  const none = { storage: false, realtime: false, functions: false, pooler: false };
  const dash = `"dash_${ref}"`;

  it('USAGE + SELECT on tables and sequences for each Studio schema that exists, and default privileges for what is created later', () => {
    const stmts = dashReadStatements(ref, all, [...STUDIO_SCHEMAS]);
    for (const s of STUDIO_SCHEMAS) {
      expect(stmts).toContain(`GRANT USAGE ON SCHEMA "${s}" TO ${dash}`);
      expect(stmts).toContain(`GRANT SELECT ON ALL TABLES IN SCHEMA "${s}" TO ${dash}`);
      expect(stmts).toContain(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${s}" TO ${dash}`);
    }
    // objects the project's own service roles create later (migrations run as auth_<ref>, stor_<ref>, rt_<ref>, pool_<ref>)
    for (const [role, schema] of [[`auth_${ref}`, 'auth'], [`stor_${ref}`, 'storage'], [`rt_${ref}`, 'realtime'], [`pool_${ref}`, 'public'], ['supabase_admin', 'extensions']] as const) {
      expect(stmts).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE "${role}" IN SCHEMA "${schema}" GRANT SELECT ON TABLES TO ${dash}`);
      expect(stmts).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE "${role}" IN SCHEMA "${schema}" GRANT USAGE, SELECT ON SEQUENCES TO ${dash}`);
    }
  });

  it('names only roles that exist for this project, and only schemas that are present', () => {
    const stmts = dashReadStatements(ref, none, ['public', 'auth']).join('\n');
    expect(stmts).not.toMatch(/stor_|rt_|pool_/);
    expect(stmts).not.toMatch(/"storage"|"realtime"|"extensions"/);
    expect(dashReadStatements(ref, all, [])).toEqual([]);
  });

  it('nothing cluster-wide: no role membership, no PUBLIC, no other grantee, no write privilege, every statement scoped to a schema', () => {
    for (const s of dashReadStatements(ref, all, [...STUDIO_SCHEMAS])) {
      expect(s).not.toMatch(/pg_read_all_data|pg_read_all_stats|pg_monitor|pg_authid|WITH GRANT|INSERT|UPDATE|DELETE|ALL PRIVILEGES/i);
      expect(s).not.toMatch(/\bTO PUBLIC\b/);
      expect(s).toMatch(/IN SCHEMA|ON SCHEMA/);
      expect(s.endsWith(` TO ${dash}`), s).toBe(true);
    }
  });
});
