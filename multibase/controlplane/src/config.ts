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
  realtimeEnabled: boolean;
  realtimeApiJwtSecret: string;
  uiDir: string;
  caddySocket: string;
  dockerSocket: string;
  authImage: string;
  restImage: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (v === undefined || v === '') throw new Error(`missing required environment variable ${name}`);
  return v;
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
    realtimeEnabled,
    realtimeApiJwtSecret: realtimeEnabled ? required(env, 'REALTIME_API_JWT_SECRET') : '',
    uiDir: env['UI_DIR'] ?? '/app/ui',
    caddySocket: env['CADDY_ADMIN_SOCKET'] ?? '/run/caddy-admin/admin.sock',
    dockerSocket: env['DOCKER_SOCKET'] ?? '/var/run/docker.sock',
    authImage: env['AUTH_IMAGE'] ?? 'public.ecr.aws/supabase/gotrue:v2.199.0',
    restImage: env['REST_IMAGE'] ?? 'postgrest/postgrest:v14.18',
  };
}
