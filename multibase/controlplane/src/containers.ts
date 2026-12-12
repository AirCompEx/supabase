import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import type { ProjectSecrets } from './crypto.js';
import type { ContainerSpec } from './docker.js';

export const APPS_NETWORK = 'multibase-apps';
const MEMORY_BYTES = 128 * 1024 * 1024;

export const authName = (ref: string): string => `auth-${ref}`;
export const restName = (ref: string): string => `rest-${ref}`;
export const projectHost = (cfg: Pick<Config, 'domain'>, ref: string): string => `${ref}.${cfg.domain}`;

const dbUrl = (user: string, password: string, ref: string): string =>
  `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@db:5432/app_${ref}`;

// Per-project containers receive only that project's own roles and secrets: never the superuser or pgbouncer password.
export function authSpec(cfg: Config, ref: string, s: ProjectSecrets): ContainerSpec {
  const url = `http://${projectHost(cfg, ref)}`;
  return {
    name: authName(ref),
    image: cfg.authImage,
    network: APPS_NETWORK,
    memoryBytes: MEMORY_BYTES,
    labels: { 'multibase.project': ref, 'multibase.service': 'auth' },
    env: [
      'GOTRUE_API_HOST=0.0.0.0',
      'GOTRUE_API_PORT=9999',
      `API_EXTERNAL_URL=${url}/auth/v1`,
      'GOTRUE_DB_DRIVER=postgres',
      `GOTRUE_DB_DATABASE_URL=${dbUrl(`auth_${ref}`, s.passwords.auth, ref)}`,
      `GOTRUE_SITE_URL=${url}`,
      `GOTRUE_JWT_SECRET=${s.jwt_secret}`,
      'GOTRUE_JWT_EXP=3600',
      'GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated',
      'GOTRUE_DISABLE_SIGNUP=false',
      'GOTRUE_EXTERNAL_EMAIL_ENABLED=true',
      'GOTRUE_MAILER_AUTOCONFIRM=true',
      // bounded pool, below the auth_<ref> role's CONNECTION LIMIT (roles.ts): a burst queues inside GoTrue instead of failing "too many connections"
      'GOTRUE_DB_MAX_POOL_SIZE=6',
      'GOTRUE_DB_MAX_IDLE_POOL_SIZE=2',
    ],
  };
}

export function restSpec(cfg: Config, ref: string, s: ProjectSecrets): ContainerSpec {
  return {
    name: restName(ref),
    image: cfg.restImage,
    network: APPS_NETWORK,
    memoryBytes: MEMORY_BYTES,
    labels: { 'multibase.project': ref, 'multibase.service': 'rest' },
    env: [
      `PGRST_DB_URI=${dbUrl(`pgrst_${ref}`, s.passwords.pgrst, ref)}`,
      'PGRST_DB_SCHEMAS=public',
      'PGRST_DB_EXTRA_SEARCH_PATH=public,extensions',
      'PGRST_DB_ANON_ROLE=anon',
      `PGRST_JWT_SECRET=${s.jwt_secret}`,
      'PGRST_DB_USE_LEGACY_GUCS=false',
      'PGRST_DB_POOL=5',
      'PGRST_SERVER_PORT=3000',
    ],
  };
}

export const projectContainers = (cfg: Config, ref: string, s: ProjectSecrets): ContainerSpec[] => [authSpec(cfg, ref, s), restSpec(cfg, ref, s)];

export const functionsName = (ref: string): string => `functions-${ref}`;

// Edge Functions (spec 5.2): always a per-project container. Its source is the project's own sub-directory of the functions
// volume (read-only here; the control plane is the only writer). It connects as fn_<ref> (service_role only), never postgres.
// routerHash: sha256 of the router source the container loads at start; in the stamp, so a container started with another router is replaced
export function functionsSpec(cfg: Config, ref: string, s: ProjectSecrets, routerHash?: string): ContainerSpec {
  const host = projectHost(cfg, ref);
  return {
    stampExtra: routerHash,
    name: functionsName(ref),
    image: cfg.functionsImage,
    network: APPS_NETWORK,
    memoryBytes: 512 * 1024 * 1024,
    // multibase.router: informational (tests and `docker inspect` can see which router the container loaded); the stamp carries the decision
    labels: { 'multibase.project': ref, 'multibase.service': 'functions', ...(routerHash ? { 'multibase.router': routerHash } : {}) },
    cmd: ['start', '--main-service', '/home/deno/functions/main', '-p', '9000', '--user-worker-request-idle-timeout', '150000'],
    // The project's public URL must work from inside the container. A link gives this container alone a DNS alias for the gateway on
    // multibase-apps, looked up by name at each query, so it follows a recreated Caddy without a fixed address or subnet. The host's
    // published port would not do: it listens on loopback only, which a Linux engine does not reach through host-gateway.
    links: [`${cfg.gatewayContainer}:${host}`],
    volumeMounts: [{ volume: cfg.functionsVolume, subpath: ref, target: '/home/deno/functions' }],
    env: [
      'VERIFY_JWT=true',
      `JWT_SECRET=${s.jwt_secret}`,
      `SUPABASE_URL=http://${host}`,
      `SUPABASE_ANON_KEY=${s.anon_key}`,
      `SUPABASE_SERVICE_ROLE_KEY=${s.service_role_key}`,
      `SUPABASE_DB_URL=${dbUrl(`fn_${ref}`, s.passwords.fn, ref)}`,
    ],
  };
}

// auth + rest always; functions when the project's flag says so
export const containersFor = (cfg: Config, ref: string, s: ProjectSecrets, functions: boolean, routerHash?: string): ContainerSpec[] => [
  ...projectContainers(cfg, ref, s),
  ...(functions ? [functionsSpec(cfg, ref, s, routerHash)] : []),
];

export const SPEC_LABEL = 'multibase.spec';

// The compose project of the installation that created a project container. A Docker daemon can host several installations, all with
// multibase.project=<ref> containers; scripts/teardown.mjs removes only the ones labelled with its own installation. Not part of the spec
// stamp (adding it must not recreate the running containers); containers made before it existed have none and are matched by network.
export const INSTALL_LABEL = 'multibase.install';

// fingerprint of everything that defines a container, so reconcile can tell when an upgrade changed it
export const specStamp = (spec: ContainerSpec): string =>
  createHash('sha256').update(JSON.stringify([spec.image, spec.env, spec.cmd, spec.links, spec.volumeMounts, spec.memoryBytes, spec.network, ...(spec.stampExtra === undefined ? [] : [spec.stampExtra])])).digest('hex').slice(0, 16);
