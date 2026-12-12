import { describe, expect, it, vi } from 'vitest';
import { newProjectSecrets } from '../src/crypto.js';
import { POSTGRES_MEMBERSHIP_ALLOWLIST, PROJECT_PARENT_ROLES, unexpectedPostgresMemberships, unexpectedRolePowers, warnOnPostgresMemberships, warnOnReachableRolePowers } from '../src/rolecheck.js';
import { projectRoles } from '../src/roles.js';
import { readSqlStatements } from '../src/sql.js';

const stock = POSTGRES_MEMBERSHIP_ALLOWLIST.map((role) => ({ role, admin: false }));
const dbWith = (rows: { role: string; admin: boolean }[]) => ({ admin: { query: async () => ({ rows, rowCount: rows.length }) } }) as never;

describe('db/hardening.sql: cross-tenant memberships of postgres', () => {
  const stmts = readSqlStatements(new URL('../../db/hardening.sql', import.meta.url));
  it('revokes pg_monitor, pg_create_subscription and pg_signal_backend from postgres', () => {
    expect(stmts).toContain('REVOKE pg_monitor FROM postgres CASCADE');
    expect(stmts).toContain('REVOKE pg_create_subscription FROM postgres CASCADE');
    expect(stmts).toContain('REVOKE pg_signal_backend FROM postgres CASCADE');
  });
  it('revokes pg_read_all_data from postgres: it reads pg_authid, the other projects\' password verifiers', () => {
    expect(stmts).toContain('REVOKE pg_read_all_data FROM postgres CASCADE');
    expect(POSTGRES_MEMBERSHIP_ALLOWLIST).not.toContain('pg_read_all_data');
  });
  it('revokes the ADMIN OPTION on every shared role', () => {
    for (const r of ['anon', 'authenticated', 'service_role', 'authenticator', 'pg_read_all_data', 'supabase_privileged_role']) expect(stmts).toContain(`REVOKE ADMIN OPTION FOR ${r} FROM postgres CASCADE`);
  });
  it('every REVOKE of a role from postgres carries CASCADE (a dependent grant made by postgres makes a plain REVOKE fail the bootstrap)', () => {
    const revokes = stmts.filter((s) => /^REVOKE\b/i.test(s));
    expect(revokes.length).toBeGreaterThanOrEqual(10);
    for (const s of revokes) expect(s, s).toMatch(/ FROM postgres CASCADE$/);
  });
  it('is idempotent as text: only ALTER ROLE and REVOKE statements, nothing that fails on a second run', () => {
    for (const s of stmts) expect(s, s).toMatch(/^(ALTER ROLE|REVOKE) /);
  });
});

describe('postgres membership self-check', () => {
  it('the allowlist set itself is clean', () => {
    expect(unexpectedPostgresMemberships(stock)).toEqual([]);
  });
  it('flags a role outside the allowlist and an ADMIN OPTION, naming them', () => {
    expect(unexpectedPostgresMemberships([...stock, { role: 'pg_monitor', admin: false }])).toEqual(['member of pg_monitor']);
    expect(unexpectedPostgresMemberships([{ role: 'anon', admin: true }])).toEqual(['ADMIN OPTION on anon']);
  });
  it('logs a loud warning and does not throw when a membership is outside the allowlist', async () => {
    const log = vi.fn();
    const bad = await warnOnPostgresMemberships(dbWith([...stock, { role: 'pg_create_subscription', admin: true }]), log);
    expect(bad).toEqual(['member of pg_create_subscription']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toMatch(/SECURITY WARNING.*pg_create_subscription/);
  });
  it('stays silent on the allowlisted set', async () => {
    const log = vi.fn();
    expect(await warnOnPostgresMemberships(dbWith(stock), log)).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });
  it('a failing query is logged as a warning, not thrown', async () => {
    const log = vi.fn();
    const db = { admin: { query: async () => { throw new Error('connection reset'); } } } as never;
    await expect(warnOnPostgresMemberships(db, log)).resolves.toEqual([]);
    expect(log.mock.calls[0]![0]).toMatch(/could not verify.*connection reset/);
  });
});

describe('cluster-wide powers reachable from a project role', () => {
  const row = (from: string, role: string, power: Partial<Record<'superuser' | 'createrole' | 'createdb' | 'replication', boolean>>) => ({ from, role, superuser: false, createrole: false, createdb: false, replication: false, ...power });
  const a = 'aaaaaaaaaa';
  const b = 'bbbbbbbbbb';

  it('hardening.sql takes CREATEROLE (and createdb, replication) from the auth and storage admin roles', () => {
    const stmts = readSqlStatements(new URL('../../db/hardening.sql', import.meta.url));
    for (const r of ['supabase_auth_admin', 'supabase_storage_admin']) expect(stmts).toContain(`ALTER ROLE ${r} NOCREATEDB NOCREATEROLE NOREPLICATION`);
  });

  it('reports each of the four powers, naming the role and who reaches it', () => {
    expect(
      unexpectedRolePowers([
        row(`auth_${a}`, 'supabase_auth_admin', { createrole: true }),
        row(`auth_${b}`, 'supabase_auth_admin', { createrole: true }),
        row(`dash_${a}`, 'dashboard_user', { createrole: true, createdb: true, replication: true }),
        row(`fn_${a}`, 'supabase_admin', { superuser: true }),
      ]),
    ).toEqual([
      `supabase_auth_admin (createrole) reachable from auth_${a}, auth_${b}`,
      `dashboard_user (createrole, createdb, replication) reachable from dash_${a}`,
      `supabase_admin (superuser) reachable from fn_${a}`,
    ]);
  });

  it('accepts exactly rt_<ref> own REPLICATION: not another project reaching it, not another power on it, not another role', () => {
    expect(unexpectedRolePowers([row(`rt_${a}`, `rt_${a}`, { replication: true })])).toEqual([]);
    expect(unexpectedRolePowers([row(`rt_${b}`, `rt_${a}`, { replication: true })])).toEqual([`rt_${a} (replication) reachable from rt_${b}`]);
    expect(unexpectedRolePowers([row(`rt_${a}`, `rt_${a}`, { replication: true, createdb: true })])).toEqual([`rt_${a} (createdb) reachable from rt_${a}`]);
    expect(unexpectedRolePowers([row(`stor_${a}`, `stor_${a}`, { replication: true })])).toHaveLength(1);
  });

  it('walks every stock parent of the project roles, so an empty cluster is checked too', () => {
    const parents = projectRoles(a, newProjectSecrets(), { storage: true, realtime: true, functions: true, pooler: true }).map((r) => r.parent);
    expect([...PROJECT_PARENT_ROLES].sort()).toEqual([...new Set(parents)].sort());
  });

  it('logs a SECURITY WARNING for a finding or a failed query, is silent when clean, and never throws', async () => {
    const log = vi.fn();
    const found = [row(`stor_${a}`, 'supabase_storage_admin', { createrole: true })];
    await warnOnReachableRolePowers({ admin: { query: async () => ({ rows: found }) } } as never, log);
    expect(log.mock.calls[0]![0]).toMatch(/^\[SECURITY WARNING\].*supabase_storage_admin \(createrole\)/);
    log.mockClear();
    await warnOnReachableRolePowers({ admin: { query: async () => ({ rows: [] }) } } as never, log);
    expect(log).not.toHaveBeenCalled();
    await expect(warnOnReachableRolePowers({ admin: { query: async () => { throw new Error('gone'); } } } as never, log)).resolves.toEqual([]);
    expect(log.mock.calls[0]![0]).toMatch(/could not verify.*gone/);
  });
});
