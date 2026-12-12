import pg from 'pg';
import type { Config } from './config.js';
import type { PoolerAdmin } from './pooler.js';
import type { ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import type { Docker } from './docker.js';
import { authName, functionsName, restName } from './containers.js';
import type { ProjectRow } from './registry.js';
import type { RealtimeAdmin } from './realtime.js';
import type { StorageAdmin } from './storage.js';
import { httpCall } from './http.js';
import { projectHost } from './containers.js';

export interface ServiceHealth {
  enabled: boolean;
  ok: boolean | null;
  detail: string;
}

export interface Health {
  ref: string;
  ok: boolean;
  services: Record<'database' | 'auth' | 'rest' | 'realtime' | 'storage' | 'functions' | 'pooler', ServiceHealth>;
}

const off = (): ServiceHealth => ({ enabled: false, ok: null, detail: 'off' });

async function probe(fn: () => Promise<string>): Promise<{ ok: boolean; detail: string }> {
  try {
    return { ok: true, detail: await fn() };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// Probes the control plane can reach: it is not on multibase-apps, so containers are probed with `docker exec`.
export class HealthChecker {
  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly docker: Docker,
    private readonly storage: StorageAdmin,
    private readonly realtimeAdmin: RealtimeAdmin,
    private readonly pooler: PoolerAdmin,
  ) {}

  // End to end: a real query through Supavisor's transaction port as the project's own pool role.
  private async poolerProbe(ref: string, secrets: ProjectSecrets): Promise<string> {
    if (!(await this.pooler.hasTenant(ref))) throw new Error('tenant not registered');
    const client = new pg.Client({ host: 'supavisor', port: 6543, user: `pool_${ref}.${ref}`, password: secrets.passwords.pool, database: `app_${ref}`, connectionTimeoutMillis: 8000 });
    client.on('error', () => undefined);
    await client.connect();
    try {
      const r = await client.query<{ db: string }>('select current_database() as db');
      if (r.rows[0]?.db !== `app_${ref}`) throw new Error(`pooler reached ${r.rows[0]?.db ?? 'nothing'}`);
      return 'select 1 through pooler ok';
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async execProbe(container: string, cmd: string[]): Promise<string> {
    if (!(await this.docker.isRunning(container))) throw new Error('container not running');
    const code = await this.docker.execExitCode(container, cmd);
    if (code !== 0) throw new Error(`probe exited ${code}`);
    return 'healthy';
  }

  // postgrest --ready refuses the 0.0.0.0 listener the gateway needs, so PostgREST is probed through Caddy: this also proves the route.
  private async restProbe(row: ProjectRow): Promise<string> {
    if (!(await this.docker.isRunning(restName(row.ref)))) throw new Error('container not running');
    // status only: the body is the tenant's whole OpenAPI document, which can be megabytes and is never needed here
    const res = await httpCall({ host: 'caddy', port: 80, path: '/rest/v1/', headers: { host: projectHost(this.cfg, row.ref) }, timeoutMs: 5000, discardBody: true });
    if (res.status !== 200) throw new Error(`GET /rest/v1/ answered ${res.status}`);
    return 'healthy';
  }

  // The router answers 401 without a JWT; any answer below 500 through Caddy proves container, router and route.
  private async functionsProbe(row: ProjectRow): Promise<string> {
    if (!(await this.docker.isRunning(functionsName(row.ref)))) throw new Error('container not running');
    const res = await httpCall({ host: 'caddy', port: 80, path: '/functions/v1/', headers: { host: projectHost(this.cfg, row.ref) }, timeoutMs: 5000, maxBytes: 16 * 1024 });
    if (res.status >= 500 || res.status === 404 && res.body === 'not found') throw new Error(`GET /functions/v1/ answered ${res.status}`);
    return 'healthy';
  }

  // Concurrent checks of one project share a single in-flight run, and its result is reused for CACHE_MS after it finished, so a
  // dashboard polling (or a hostile client hammering) /health cannot multiply the probes: at most one set per project per window.
  // The key carries the status and service flags, so a lifecycle change is never answered with the answer of the old state.
  private readonly inflight = new Map<string, { key: string; promise: Promise<Health>; doneAt?: number }>();
  static readonly CACHE_MS = 2000;
  now: () => number = Date.now;

  check(row: ProjectRow, secrets: ProjectSecrets): Promise<Health> {
    const key = `${row.status}|${row.storage}|${row.realtime}|${row.functions}|${row.pooler}`;
    const hit = this.inflight.get(row.ref);
    if (hit && hit.key === key && (hit.doneAt === undefined || this.now() - hit.doneAt < HealthChecker.CACHE_MS)) return hit.promise;
    const entry: { key: string; promise: Promise<Health>; doneAt?: number } = { key, promise: this.run(row, secrets) };
    entry.promise.then(() => void (entry.doneAt = this.now()), () => {
      // a run that threw must not be served again: drop it so the next call probes afresh
      if (this.inflight.get(row.ref) === entry) this.inflight.delete(row.ref);
    });
    this.inflight.set(row.ref, entry);
    return entry.promise;
  }

  private async run(row: ProjectRow, secrets: ProjectSecrets): Promise<Health> {
    const ref = row.ref;
    const [database, auth, rest, storage, realtimeProbe, poolerProbe, functionsProbe] = await Promise.all([
      probe(() =>
        this.db.withClient(`pgrst_${ref}`, secrets.passwords.pgrst, `app_${ref}`, async (c) => {
          await c.query('SELECT 1');
          return 'select 1 ok';
        }),
      ),
      probe(() => this.execProbe(authName(ref), ['wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:9999/health'])),
      probe(() => this.restProbe(row)),
      row.storage === 'off'
        ? Promise.resolve(undefined)
        : probe(async () => {
            if (!(await this.storage.hasTenant(ref))) throw new Error('tenant not registered');
            // registration lives in the admin service (5001); objects are served by the data service (5000), probed on its own /status
            if (!(await this.storage.available())) throw new Error('storage data service does not answer /status with 2xx');
            return 'tenant registered, data service up';
          }),
      row.realtime === 'off'
        ? Promise.resolve(undefined)
        : probe(async () => {
            if (!(await this.realtimeAdmin.hasTenant(ref))) throw new Error('tenant not registered');
            if (!(await this.realtimeAdmin.health(ref))) throw new Error('tenant unhealthy');
            return 'tenant healthy';
          }),
      row.pooler === 'off' ? Promise.resolve(undefined) : probe(() => this.poolerProbe(ref, secrets)),
      row.functions === 'off' ? Promise.resolve(undefined) : probe(() => this.functionsProbe(row)),
    ]);
    const realtime: ServiceHealth = realtimeProbe ? { enabled: true, ...realtimeProbe } : off();
    const services = {
      database: { enabled: true, ...database },
      auth: { enabled: true, ...auth },
      rest: { enabled: true, ...rest },
      realtime,
      storage: storage ? { enabled: true, ...storage } : off(),
      functions: functionsProbe ? { enabled: true, ...functionsProbe } : off(),
      pooler: poolerProbe ? { enabled: true, ...poolerProbe } : off(),
    };
    const ok = Object.values(services).every((s) => !s.enabled || s.ok === true);
    return { ref, ok, services };
  }
}
