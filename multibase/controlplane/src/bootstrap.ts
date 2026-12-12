import pg from 'pg';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { retry, sleep } from './http.js';
import { warnOnPostgresMemberships, warnOnReachableRolePowers } from './rolecheck.js';
import { ident, lit, readSqlStatements } from './sql.js';

const dbFile = (name: string): URL => new URL(`../../db/${name}`, import.meta.url);

// revoked from PUBLIC once everything exists (spec 5.3 / 5.5); only superusers and named roles connect
const LOCKED_DATABASES = ['template1', 'postgres', '_supabase', 'multibase', 'multibase_storage', 'multibase_template'];

async function exists(db: Db, sql: string, params: unknown[] = []): Promise<boolean> {
  return ((await db.admin.query(sql, params)).rowCount ?? 0) > 0;
}

async function buildTemplate(cfg: Config, db: Db): Promise<void> {
  const state = await db.admin.query<{ datistemplate: boolean }>("SELECT datistemplate FROM pg_database WHERE datname = 'multibase_template'");
  const row = state.rows[0];
  if (row?.datistemplate) return;
  if (row) await db.admin.query('DROP DATABASE multibase_template');

  const statements = readSqlStatements(dbFile('template.sql'));
  let lastError = 'unknown';
  for (let attempt = 1; attempt <= 30; attempt++) {
    const client = new pg.Client({ host: cfg.dbHost, port: cfg.dbPort, user: 'supabase_admin', password: cfg.superuserPassword, database: 'template1' });
    await client.connect();
    try {
      for (const stmt of statements) await client.query(stmt);
      return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (!/being accessed by other users/.test(lastError)) throw err;
    } finally {
      await client.end().catch(() => undefined);
    }
    await sleep(500);
  }
  throw new Error(`multibase_template build kept failing: ${lastError}`);
}

export async function bootstrapDatabase(cfg: Config, db: Db): Promise<void> {
  await retry('database connection', 60, 2000, () => db.admin.query('SELECT 1'));

  // pg_net's worker logs in as `postgres`, which is NOLOGIN below
  const net = await db.admin.query<{ pg_net_username: string }>("SELECT current_setting('pg_net.username', true) AS pg_net_username");
  if (net.rows[0]?.pg_net_username !== 'supabase_admin') {
    await db.admin.query("ALTER SYSTEM SET pg_net.username = 'supabase_admin'");
    await db.admin.query('SELECT pg_reload_conf()');
  }

  for (const stmt of readSqlStatements(dbFile('hardening.sql'))) await db.admin.query(stmt);
  await warnOnPostgresMemberships(db);
  await warnOnReachableRolePowers(db);
  await db.admin.query(`ALTER ROLE pgbouncer PASSWORD ${lit(cfg.pgbouncerPassword)}`);

  const cpExists = await exists(db, "SELECT 1 FROM pg_roles WHERE rolname = 'multibase_cp'");
  await db.admin.query(`${cpExists ? 'ALTER' : 'CREATE'} ROLE multibase_cp LOGIN PASSWORD ${lit(cfg.cpPassword)}`);
  // `_supabase` holds Supavisor's own metadata (schema _supavisor, created by its migrations), as stock
  for (const name of ['multibase', 'multibase_storage', '_supabase']) {
    if (!(await exists(db, 'SELECT 1 FROM pg_database WHERE datname = $1', [name]))) {
      await db.admin.query(`CREATE DATABASE ${ident(name)} OWNER multibase_cp TEMPLATE template0`);
    }
  }

  await db.asAdmin('_supabase', (c) => c.query('CREATE SCHEMA IF NOT EXISTS _supavisor AUTHORIZATION multibase_cp'));

  await buildTemplate(cfg, db);

  // Realtime's own metadata schema; created after the template so projects do not inherit it
  if (cfg.realtimeEnabled) await db.asAdmin('postgres', (c) => c.query('CREATE SCHEMA IF NOT EXISTS _realtime'));

  for (const name of LOCKED_DATABASES) {
    if (await exists(db, 'SELECT 1 FROM pg_database WHERE datname = $1', [name])) {
      await db.admin.query(`REVOKE CONNECT ON DATABASE ${ident(name)} FROM PUBLIC`);
    }
  }

  for (const stmt of readSqlStatements(dbFile('registry.sql'))) await db.registry.query(stmt);
}
