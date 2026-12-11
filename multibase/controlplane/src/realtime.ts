import { signJwt } from './crypto.js';
import { httpCall, parseJson, sleep } from './http.js';

export interface RealtimeTenant {
  ref: string;
  jwtSecret: string;
  dbName: string;
  dbUser: string;
  dbPassword: string;
}

// Client for the shared Realtime service: tenant API on :4000 under /api, JWT signed with API_JWT_SECRET (known only to the control plane).
export class RealtimeAdmin {
  constructor(
    private readonly apiSecret: string,
    private readonly domain: string,
  ) {}

  private call(method: string, path: string, host?: string, body?: unknown) {
    const token = signJwt(this.apiSecret, { iss: 'multibase', exp: Math.floor(Date.now() / 1000) + 120 });
    return httpCall({
      host: 'realtime',
      port: 4000,
      method,
      path,
      headers: { authorization: `Bearer ${token}`, ...(host ? { host } : {}) },
      ...(body === undefined ? {} : { body }),
      timeoutMs: 20_000,
    });
  }

  async available(): Promise<boolean> {
    try {
      return (await httpCall({ host: 'realtime', port: 4000, path: '/', timeoutMs: 3000 })).status < 500;
    } catch {
      return false;
    }
  }

  async hasTenant(ref: string): Promise<boolean> {
    return (await this.call('GET', `/api/tenants/${ref}`)).status === 200;
  }

  async listTenants(): Promise<string[]> {
    const res = await this.call('GET', '/api/tenants');
    if (res.status !== 200) throw new Error(`realtime list tenants failed (${res.status})`);
    const data = (parseJson(res.body) as { data?: { external_id: string }[] } | undefined)?.data ?? [];
    return data.map((t) => t.external_id);
  }

  private tenantBody(t: RealtimeTenant) {
    return {
      tenant: {
        name: t.ref,
        external_id: t.ref,
        jwt_secret: t.jwtSecret,
        max_concurrent_users: 200,
        extensions: [
          {
            type: 'postgres_cdc_rls',
            settings: {
              db_name: t.dbName,
              db_host: 'db',
              db_user: t.dbUser,
              db_password: t.dbPassword,
              db_port: '5432',
              region: 'us-east-1',
              poll_interval_ms: 100,
              poll_max_record_bytes: 1048576,
              ssl_enforced: false,
            },
          },
        ],
      },
    };
  }

  async registerTenant(t: RealtimeTenant): Promise<void> {
    if (await this.hasTenant(t.ref)) return;
    const res = await this.call('POST', '/api/tenants', undefined, this.tenantBody(t));
    if (res.status !== 201) throw new Error(`realtime register tenant ${t.ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  // Create-or-update in place (PUT), so the stored settings (the tenant database password) are re-encrypted with Realtime's
  // current DB_ENC_KEY. Not delete+register: DELETE decrypts the stored settings first and fails under a rotated key.
  // Idempotent: PUT on an absent tenant creates it.
  async replaceTenant(t: RealtimeTenant): Promise<void> {
    const res = await this.call('PUT', `/api/tenants/${t.ref}`, undefined, this.tenantBody(t));
    if (res.status !== 200 && res.status !== 201) throw new Error(`realtime update tenant ${t.ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async deleteTenant(ref: string): Promise<void> {
    const res = await this.call('DELETE', `/api/tenants/${ref}`);
    if (res.status !== 204 && res.status !== 200 && res.status !== 404) throw new Error(`realtime delete tenant ${ref} failed (${res.status}): ${res.body.slice(0, 200)}`);
  }

  // The tenant health endpoint also makes Realtime connect to the tenant database, which runs its migrations.
  async health(ref: string): Promise<boolean> {
    const res = await this.call('GET', `/api/tenants/${ref}/health`, `${ref}.${this.domain}`);
    if (res.status !== 200) return false;
    return (parseJson(res.body) as { data?: { healthy?: boolean } } | undefined)?.data?.healthy === true;
  }

  // Waits until the migration count stops changing (the service runs them asynchronously and exposes no "done" flag).
  async settled(count: () => Promise<number>, atLeast: number, timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let prev = -1;
    let stable = 0;
    while (Date.now() < deadline) {
      const n = await count().catch(() => -1);
      stable = n === prev && n >= atLeast ? stable + 1 : 0;
      if (stable >= 3) return n;
      prev = n;
      await sleep(2000);
    }
    throw new Error(`realtime migrations did not settle (last count ${prev})`);
  }
}
