import pg from 'pg';
import type { Config } from './config.js';

export type SessionConfig = Pick<pg.ClientConfig, 'application_name' | 'options' | 'query_timeout'>;

// A database a project owner can write to holds their code. Superuser sessions therefore fire no event trigger (login ones included, so
// it has to be a startup option) and resolve unqualified names in pg_catalog only. They must never touch a tenant-writable relation:
// its triggers would run as the superuser, and SET ROLE is no defence (the trigger can RESET ROLE). Use withClient with a project role.
const ADMIN_SESSION: SessionConfig = { application_name: 'multibase-admin', options: '-c event_triggers=off -c search_path=pg_catalog' };

export interface Db {
  admin: pg.Pool;
  registry: pg.Pool;
  withClient<T>(user: string, password: string, database: string, fn: (c: pg.Client) => Promise<T>, session?: SessionConfig): Promise<T>;
  asAdmin<T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function logPoolError(label: string) {
  return (err: Error): void => console.error(`[db] ${label} pool error: ${err.message}`);
}

export function createDb(cfg: Config): Db {
  const base = { host: cfg.dbHost, port: cfg.dbPort, connectionTimeoutMillis: 10_000 };
  // template1, not postgres: the template build terminates every session on `postgres`
  const admin = new pg.Pool({ ...base, user: 'supabase_admin', password: cfg.superuserPassword, database: 'template1', max: 4 });
  const registry = new pg.Pool({ ...base, user: 'multibase_cp', password: cfg.cpPassword, database: 'multibase', max: 4 });
  admin.on('error', logPoolError('admin'));
  registry.on('error', logPoolError('registry'));

  async function withClient<T>(user: string, password: string, database: string, fn: (c: pg.Client) => Promise<T>, session: SessionConfig = {}): Promise<T> {
    const client = new pg.Client({ ...base, ...session, user, password, database });
    client.on('error', logPoolError(`client ${user}`));
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  return {
    admin,
    registry,
    withClient,
    asAdmin: (database, fn) => withClient('supabase_admin', cfg.superuserPassword, database, fn, ADMIN_SESSION),
    close: async () => {
      await Promise.all([admin.end(), registry.end()]);
    },
  };
}
