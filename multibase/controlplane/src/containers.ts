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
