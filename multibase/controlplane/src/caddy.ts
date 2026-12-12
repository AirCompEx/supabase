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
  functions: boolean;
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

// CORS policy (README): any origin ("*"), no credentials. Browser apps authenticate with Authorization/apikey headers, never cookies,
// so "*" is as safe as reflecting the origin and matches the hosted platform. It is applied here, once, for every path of a project,
// so GoTrue, PostgREST, Storage, Realtime's HTTP side and the functions router all answer the same way. A preflight is answered by
// the gateway itself and echoes whatever headers the browser asks for (apikey, authorization, x-client-info, content-profile,
// accept-profile, prefer, range, x-upsert, tus headers, ...). `set` replaces a value the upstream already sent, so nothing is doubled.
const EXPOSE = 'Content-Range, Content-Length, Content-Type, ETag, Location, Preference-Applied, Retry-After, Upload-Offset, Upload-Length, Tus-Resumable, X-Supabase-Api-Version, sb-error-code, x-deno-execution-id, x-sb-error-code';
const METHODS = 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS';

const corsHandler = (): Record<string, unknown> => ({
  handler: 'headers',
  // deferred: applied when the response is written, i.e. after the proxy copied the upstream's own CORS headers, so `set` replaces them
  response: { deferred: true, set: { 'Access-Control-Allow-Origin': ['*'], 'Access-Control-Expose-Headers': [EXPOSE] } },
});

const preflightRoute = (): Record<string, unknown> => ({
  match: [{ method: ['OPTIONS'], header: { 'Access-Control-Request-Method': ['*'] } }],
  handle: [
    {
      handler: 'static_response',
      status_code: 204,
      headers: {
        'Access-Control-Allow-Origin': ['*'],
        'Access-Control-Allow-Methods': [METHODS],
        'Access-Control-Allow-Headers': ['{http.request.header.Access-Control-Request-Headers}'],
        'Access-Control-Max-Age': ['86400'],
        Vary: ['Access-Control-Request-Headers'],
      },
    },
  ],
});

// Spec 5.4. Prefix routes first; anything else on the project host is 404.
export function activeRoute(t: RouteTarget): CaddyRoute {
  const subroutes: Record<string, unknown>[] = [
    preflightRoute(),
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
  // Studio and supabase-js call /graphql/v1 (upstream: Kong -> PostgREST /rpc/graphql through pg_graphql). pg_graphql is available in the
  // image but not installed in the template and PostgREST exposes only `public`, so there is nothing to route to: answer a clear 501.
  subroutes.push(
    prefixRoute('/graphql/v1', [
      {
        handler: 'static_response',
        status_code: 501,
        headers: { 'Content-Type': ['application/json'] },
        body: JSON.stringify({ message: 'GraphQL (pg_graphql) is not enabled in this Multibase stack', hint: 'the extension is not installed in the project template and PostgREST does not expose graphql_public' }),
      },
    ]),
  );
  if (t.functions) subroutes.push(prefixRoute('/functions/v1', [strip('/functions/v1'), proxy(`functions-${t.ref}:9000`)]));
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
    handle: [corsHandler(), { handler: 'subroute', routes: subroutes }],
    terminal: true,
  };
}

export function pausedRoute(ref: string, host: string): CaddyRoute {
  return {
    '@id': routeId(ref),
    match: [{ host: [host] }],
    // same CORS as a live project (README): a browser app must be able to read the 503 and its Retry-After, and a preflight is answered
    // 204 by the gateway like on an active project, instead of surfacing as an opaque CORS failure
    handle: [
      corsHandler(),
      {
        handler: 'subroute',
        routes: [preflightRoute(), { handle: [{ handler: 'static_response', status_code: 503, headers: { 'Retry-After': ['30'] }, body: 'project paused' }] }],
      },
    ],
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
