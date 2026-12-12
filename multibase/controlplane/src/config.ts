export interface Config {
  port: number;
  dbHost: string;
  dbPort: number;
  superuserPassword: string;
  pgbouncerPassword: string;
  cpPassword: string;
  masterKey: Buffer;
  masterKeyId: number;
  token: string;
  storageAdminKey: string;
  domain: string;
  prune: boolean;
  // minutes a row may sit in PAUSING/RESUMING before the periodic recovery runs its sequence again
  stuckMinutes: number;
  // one-time operator flag (MULTIBASE_MIGRATE_LEGACY_SECRETS=1): accept and re-seal pre-v2 secret blobs at startup; otherwise they refuse startup
  migrateLegacySecrets: boolean;
  // explicit installation id for the multibase.install container label; empty: the control plane reads its own compose project
  installId: string;
  realtimeEnabled: boolean;
  realtimeApiJwtSecret: string;
  supavisorApiJwtSecret: string;
  poolerPublicHost: string;
  poolerPublicPort: number;
  uiDir: string;
  caddySocket: string;
  dockerSocket: string;
  authImage: string;
  restImage: string;
  functionsImage: string;
  functionsVolume: string;
  functionsDir: string;
  // the Storage volume as this process sees it
  storageDir: string;
  // the storage service's TUS_URL_EXPIRY_MS (compose.yaml passes both the same value): older unfinished uploads are removed
  tusUrlExpiryMs: number;
  // the Caddy container, which functions containers resolve their own project host to
  gatewayContainer: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`missing required environment variable ${name}`);
  return v;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const masterKey = Buffer.from(required(env, 'MULTIBASE_MASTER_KEY'), 'base64');
  if (masterKey.length !== 32) throw new Error('MULTIBASE_MASTER_KEY must be 32 bytes, base64-encoded');
  const domain = env['MULTIBASE_DOMAIN'] ?? 'localhost';
  if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error('MULTIBASE_DOMAIN has invalid characters');
  const realtimeEnabled = env['REALTIME_ENABLED'] === '1';
  return {
    port: Number(env['PORT'] ?? 8080),
    dbHost: env['DB_HOST'] ?? 'db',
    dbPort: Number(env['DB_PORT'] ?? 5432),
    superuserPassword: required(env, 'DB_SUPERUSER_PASSWORD'),
    pgbouncerPassword: required(env, 'PGBOUNCER_PASSWORD'),
    cpPassword: required(env, 'MULTIBASE_CP_PASSWORD'),
    masterKey,
    masterKeyId: 1,
    token: required(env, 'CONTROLPLANE_TOKEN'),
    storageAdminKey: required(env, 'STORAGE_ADMIN_KEY'),
    domain,
    prune: env['MULTIBASE_RECONCILE_PRUNE'] === '1',
    stuckMinutes: positiveNumber(env, 'MULTIBASE_STUCK_MINUTES', 2),
    migrateLegacySecrets: env['MULTIBASE_MIGRATE_LEGACY_SECRETS'] === '1',
    installId: env['MULTIBASE_INSTALL_ID'] ?? '',
    realtimeEnabled,
    realtimeApiJwtSecret: realtimeEnabled ? required(env, 'REALTIME_API_JWT_SECRET') : '',
    supavisorApiJwtSecret: env['SUPAVISOR_API_JWT_SECRET'] ?? '',
    poolerPublicHost: env['POOLER_PUBLIC_HOST'] ?? '127.0.0.1',
    poolerPublicPort: Number(env['POOLER_PUBLIC_PORT'] ?? 6543),
    uiDir: env['UI_DIR'] ?? '/app/ui',
    caddySocket: env['CADDY_ADMIN_SOCKET'] ?? '/run/caddy-admin/admin.sock',
    dockerSocket: env['DOCKER_SOCKET'] ?? '/var/run/docker.sock',
    authImage: env['AUTH_IMAGE'] ?? 'public.ecr.aws/supabase/gotrue:v2.199.0',
    restImage: env['REST_IMAGE'] ?? 'postgrest/postgrest:v14.18',
    functionsImage: env['FUNCTIONS_IMAGE'] ?? 'public.ecr.aws/supabase/edge-runtime:v1.79.1',
    functionsVolume: env['FUNCTIONS_VOLUME'] ?? 'multibase_functions-data',
    functionsDir: env['FUNCTIONS_DIR'] ?? '/functions-data',
    storageDir: env['STORAGE_DIR'] ?? '/storage-data',
    tusUrlExpiryMs: positiveNumber(env, 'TUS_URL_EXPIRY_MS', 3_600_000),
    gatewayContainer: env['GATEWAY_CONTAINER'] ?? 'multibase-caddy-1',
  };
}
