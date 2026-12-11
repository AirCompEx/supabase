import type { Config } from './config.js';
import type { ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import type { Docker } from './docker.js';
import { authName, restName } from './containers.js';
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
  services: Record<'database' | 'auth' | 'rest' | 'realtime' | 'storage' | 'functions', ServiceHealth>;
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
  ) {}

  private async execProbe(container: string, cmd: string[]): Promise<string> {
    if (!(await this.docker.isRunning(container))) throw new Error('container not running');
    const code = await this.docker.execExitCode(container, cmd);
    if (code !== 0) throw new Error(`probe exited ${code}`);
    return 'healthy';
  }

  // postgrest --ready refuses the 0.0.0.0 listener the gateway needs, so PostgREST is probed through Caddy: this also proves the route.
  private async restProbe(row: ProjectRow): Promise<string> {
    if (!(await this.docker.isRunning(restName(row.ref)))) throw new Error('container not running');
    const res = await httpCall({ host: 'caddy', port: 80, path: '/rest/v1/', headers: { host: projectHost(this.cfg, row.ref) }, timeoutMs: 5000 });
    if (res.status !== 200) throw new Error(`GET /rest/v1/ answered ${res.status}`);
    return 'healthy';
  }

  async check(row: ProjectRow, secrets: ProjectSecrets): Promise<Health> {
    const ref = row.ref;
    const [database, auth, rest, storage, realtimeProbe] = await Promise.all([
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
            return 'tenant registered';
          }),
      row.realtime === 'off'
        ? Promise.resolve(undefined)
        : probe(async () => {
            if (!(await this.realtimeAdmin.hasTenant(ref))) throw new Error('tenant not registered');
            if (!(await this.realtimeAdmin.health(ref))) throw new Error('tenant unhealthy');
            return 'tenant healthy';
          }),
    ]);
    const realtime: ServiceHealth = realtimeProbe ? { enabled: true, ...realtimeProbe } : off();
    const services = {
      database: { enabled: true, ...database },
      auth: { enabled: true, ...auth },
      rest: { enabled: true, ...rest },
      realtime,
      storage: storage ? { enabled: true, ...storage } : off(),
      functions: off(),
    };
    const ok = Object.values(services).every((s) => !s.enabled || s.ok === true);
    return { ref, ok, services };
  }
}
