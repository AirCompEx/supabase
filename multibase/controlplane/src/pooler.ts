import { signJwt } from './crypto.js';
import { httpCall } from './http.js';

export interface PoolerTenant {
  ref: string;
  database: string;
  pgbouncerPassword: string;
  serverVersion: string;
}

// Pool sizes (per tenant): a project's apps share at most POOL_SIZE server connections, whatever number of clients connect
// (spec: 20 projects must not exhaust max_connections; matches the pool_<ref> role's CONNECTION LIMIT in roles.ts).
export const POOL_SIZE = 8;
export const MANAGER_POOL_SIZE = 2;
export const MAX_CLIENTS = 200;

// Client for the shared Supavisor: tenant API on :4000 under /api, JWT signed with API_JWT_SECRET (known only to the control plane).
// Clients connect to :6543 (transaction mode) as `<role>.<ref>`; Supavisor validates them with the pgbouncer auth_query and then
// connects to app_<ref> as that same role, so Postgres' per-database CONNECT decides what a tenant can reach.
export class PoolerAdmin {
  constructor(private readonly apiSecret: string) {}

  get enabled(): boolean {
    return this.apiSecret !== '';
  }

  private call(method: string, path: string, body?: unknown) {
    const token = signJwt(this.apiSecret, { iss: 'multibase', exp: Math.floor(Date.now() / 1000) + 120 });
    return httpCall({
      host: 'supavisor',
      port: 4000,
      method,
      path,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body }),
      timeoutMs: 20_000,
    });
  }

  async available(): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      return (await httpCall({ host: 'supavisor', port: 4000, path: '/api/health', timeoutMs: 3000 })).status < 500;
    } catch {
      return false;
    }
  }

  async hasTenant(ref: string): Promise<boolean> {
    return (await this.call('GET', `/api/tenants/${ref}`)).status === 200;
  }

  // PUT is an upsert in Supavisor; the whole tenant (and its users) is replaced, so this is idempotent.
  async putTenant(t: PoolerTenant): Promise<void> {
    const res = await this.call('PUT', `/api/tenants/${t.ref}`, {
      tenant: {
        external_id: t.ref,
        db_host: 'db',
        db_port: 5432,
        db_database: t.database,
        require_user: false,
        auth_query: 'SELECT * FROM pgbouncer.get_auth($1)',
        default_max_clients: MAX_CLIENTS,
        default_pool_size: POOL_SIZE,
        default_parameter_status: { server_version: t.serverVersion },
        users: [{ db_user: 'pgbouncer', db_password: t.pgbouncerPassword, mode_type: 'transaction', pool_size: MANAGER_POOL_SIZE, is_manager: true }],
      },
    });
    if (res.status !== 200 && res.status !== 201) throw new Error(`pooler put tenant ${t.ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async deleteTenant(ref: string): Promise<void> {
    // stop the pools first so no server connection keeps the project database open
    await this.call('GET', `/api/tenants/${ref}/terminate`).catch(() => undefined);
    const res = await this.call('DELETE', `/api/tenants/${ref}`);
    if (res.status !== 200 && res.status !== 204 && res.status !== 404) throw new Error(`pooler delete tenant ${ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }
}
