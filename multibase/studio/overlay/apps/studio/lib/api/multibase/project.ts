import { currentProject } from './context'
import type { MultibaseKeys, MultibaseProject, MultibaseStatus } from './types'

/** Studio's own project status vocabulary (PROJECT_STATUS), from the control plane lifecycle. */
const STATUS_MAP: Record<MultibaseStatus, string> = {
  ACTIVE: 'ACTIVE_HEALTHY',
  CREATING: 'COMING_UP',
  RESUMING: 'COMING_UP',
  PAUSING: 'GOING_DOWN',
  PAUSED: 'INACTIVE',
  DELETING: 'GOING_DOWN',
  FAILED: 'INIT_FAILED',
}

export const toStudioStatus = (status: MultibaseStatus) => STATUS_MAP[status] ?? 'UNKNOWN'

const ORG = { id: 1, slug: 'default-org-slug' }

/** Row shape of `/platform/projects` and `/platform/projects/{ref}` (no connection string). */
export function toStudioProject(p: MultibaseProject) {
  return {
    id: hashId(p.ref),
    ref: p.ref,
    name: p.name,
    organization_id: ORG.id,
    organization_slug: ORG.slug,
    cloud_provider: 'localhost',
    status: toStudioStatus(p.status),
    region: 'local',
    inserted_at: p.created_at,
    infra_compute_size: 'micro',
    is_branch_enabled: false,
    is_physical_backups_enabled: false,
    restUrl: `${p.url}/rest/v1/`,
    databases: [
      {
        identifier: p.ref,
        infra_compute_size: 'micro',
        region: 'local',
        status: toStudioStatus(p.status),
        cloud_provider: 'localhost',
        type: 'PRIMARY',
      },
    ],
  }
}

function hashId(ref: string) {
  let h = 0
  for (const c of ref) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h
}

export function toStudioSettings(p: MultibaseProject, keys: MultibaseKeys) {
  const url = new URL(p.url)
  return {
    app_config: {
      db_schema: 'public',
      endpoint: url.host,
      storage_endpoint: url.host,
      protocol: url.protocol.replace(':', ''),
    },
    cloud_provider: 'localhost',
    db_dns_name: '-',
    db_host: 'db',
    db_ip_addr_config: 'legacy' as const,
    db_name: `app_${p.ref}`,
    db_port: 5432,
    db_user: 'postgres',
    inserted_at: p.created_at,
    jwt_secret: keys.jwt_secret ?? '',
    name: p.name,
    ref: p.ref,
    region: 'local',
    service_api_keys: [
      { api_key: keys.anon_key, name: 'anon key', tags: 'anon' },
      { api_key: keys.service_role_key, name: 'service_role key', tags: 'service_role' },
    ],
    ssl_enforced: false,
    status: toStudioStatus(p.status),
  }
}

/** Per-request view of "which project am I talking to": upstream env vars when single-project. */
export function getProjectScope() {
  const ctx = currentProject()
  if (!ctx) {
    return {
      url: process.env.SUPABASE_URL ?? '',
      anonKey: process.env.SUPABASE_ANON_KEY ?? '',
      serviceKey: process.env.SUPABASE_SERVICE_KEY ?? '',
      jwtSecret: process.env.AUTH_JWT_SECRET,
      fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, init),
    }
  }
  return {
    url: ctx.project.url,
    anonKey: ctx.keys.anon_key,
    serviceKey: ctx.keys.service_role_key,
    jwtSecret: ctx.keys.jwt_secret,
    fetch: gatewayFetch(ctx.ref),
  }
}

/**
 * Project containers are only reachable through the gateway (Caddy), by Host header:
 * `<ref>.<domain>` resolves to the studio container itself, so requests are sent to the gateway
 * address with the project's Host.
 */
export function gatewayFetch(ref: string) {
  const gateway = new URL(process.env.MULTIBASE_GATEWAY_URL || 'http://caddy')
  const domain = process.env.MULTIBASE_DOMAIN || 'localhost'
  // `fetch` (undici) ignores a Host header, so this goes through node:http, which honours it.
  // `process.getBuiltinModule` keeps the module free of static node imports (see context.ts).
  type HttpModule = typeof import('node:http')
  const getBuiltin = (process as unknown as { getBuiltinModule: (id: string) => unknown })
    .getBuiltinModule
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const original = new URL(request.url)
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
    const http = getBuiltin(gateway.protocol === 'https:' ? 'node:https' : 'node:http') as HttpModule

    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => (headers[key] = value))
    headers.host = `${ref}.${domain}`
    if (body) headers['content-length'] = String(body.length)

    return new Promise<Response>((resolve, reject) => {
      const outgoing = http.request(
        {
          hostname: gateway.hostname,
          port: gateway.port || undefined,
          path: original.pathname + original.search,
          method: request.method,
          headers,
          timeout: 30_000,
        },
        (incoming) => {
          const chunks: Buffer[] = []
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
          incoming.on('error', reject)
          incoming.on('end', () => {
            const responseHeaders = new Headers()
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(key, v))
              else if (value !== undefined) responseHeaders.set(key, value)
            }
            const status = incoming.statusCode ?? 502
            const noBody = [101, 204, 205, 304].includes(status)
            resolve(
              new Response(noBody ? null : Buffer.concat(chunks), {
                status,
                statusText: incoming.statusMessage,
                headers: responseHeaders,
              })
            )
          })
        }
      )
      outgoing.on('timeout', () => outgoing.destroy(new Error('gateway request timed out')))
      outgoing.on('error', reject)
      request.signal.addEventListener('abort', () => outgoing.destroy(new Error('aborted')))
      outgoing.end(body)
    })
  }
}
