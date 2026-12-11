import { httpCall, parseJson } from './http.js';

const SERVER = 'srv0';
const ROUTES = `/config/apps/http/servers/${SERVER}/routes`;

export interface CaddyRoute {
  '@id': string;
  [key: string]: unknown;
}

export interface RouteTarget {
  ref: string;
  host: string;
  storage: boolean;
  realtime: boolean;
}

export const routeId = (ref: string): string => `proj-${ref}`;

const proxy = (dial: string, extraHeaders?: Record<string, string[]>): Record<string, unknown> => ({
  handler: 'reverse_proxy',
  upstreams: [{ dial }],
  ...(extraHeaders ? { headers: { request: { set: extraHeaders } } } : {}),
});

const strip = (prefix: string): Record<string, unknown> => ({ handler: 'rewrite', strip_path_prefix: prefix });

const prefixRoute = (prefix: string, handle: Record<string, unknown>[]): Record<string, unknown> => ({
  match: [{ path: [prefix, `${prefix}/*`] }],
  handle,
});

// Spec 5.4. Prefix routes first; anything else on the project host is 404.
export function activeRoute(t: RouteTarget): CaddyRoute {
  const subroutes: Record<string, unknown>[] = [
    prefixRoute('/auth/v1', [strip('/auth/v1'), proxy(`auth-${t.ref}:9999`)]),
    prefixRoute('/rest/v1', [strip('/rest/v1'), proxy(`rest-${t.ref}:3000`)]),
  ];
  if (t.storage) {
    subroutes.push(
      prefixRoute('/storage/v1', [
        strip('/storage/v1'),
        // the tenant is chosen from this header on the shared service, so it is set from the matched host, never trusted from the client
        proxy('storage:5000', { 'X-Forwarded-Host': ['{http.request.host}'] }),
      ]),
    );
  }
  if (t.realtime) {
    subroutes.push({
      match: [{ path: ['/realtime/v1/*'] }],
      handle: [{ handler: 'rewrite', uri_substring: [{ find: '/realtime/v1/', replace: '/socket/' }] }, proxy('realtime:4000')],
    });
  }
  subroutes.push({ handle: [{ handler: 'static_response', status_code: 404, body: 'not found' }] });
  return {
    '@id': routeId(t.ref),
    match: [{ host: [t.host] }],
    handle: [{ handler: 'subroute', routes: subroutes }],
    terminal: true,
  };
}

export function pausedRoute(ref: string, host: string): CaddyRoute {
  return {
    '@id': routeId(ref),
    match: [{ host: [host] }],
    handle: [{ handler: 'static_response', status_code: 503, headers: { 'Retry-After': ['30'] }, body: 'project paused' }],
    terminal: true,
  };
}

export class CaddyAdmin {
  constructor(private readonly socketPath: string) {}

  private call(method: string, path: string, body?: unknown) {
    return httpCall({ socketPath: this.socketPath, method, path, headers: { Host: 'localhost' }, ...(body === undefined ? {} : { body }) });
  }

  async ready(): Promise<boolean> {
    try {
      return (await this.call('GET', ROUTES)).status === 200;
    } catch {
      return false;
    }
  }

  async routeIds(): Promise<string[]> {
    const res = await this.call('GET', ROUTES);
    if (res.status !== 200) throw new Error(`caddy list routes failed (${res.status}): ${res.body.slice(0, 200)}`);
    const routes = (parseJson(res.body) as CaddyRoute[] | null) ?? [];
    return routes.map((r) => r['@id']).filter((id): id is string => typeof id === 'string' && id.startsWith('proj-'));
  }

  async upsertRoute(route: CaddyRoute): Promise<void> {
    const id = route['@id'];
    const existing = await this.call('GET', `/id/${id}`);
    const res = existing.status === 200 ? await this.call('PATCH', `/id/${id}`, route) : await this.call('PUT', `${ROUTES}/0`, route);
    if (res.status !== 200) throw new Error(`caddy upsert ${id} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async removeRoute(ref: string): Promise<void> {
    const res = await this.call('DELETE', `/id/${routeId(ref)}`);
    if (res.status !== 200 && res.status !== 404) throw new Error(`caddy delete ${ref} failed (${res.status}): ${res.body.slice(0, 200)}`);
  }
}
