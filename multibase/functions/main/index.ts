// Main service of a per-project Edge Functions container (edge-runtime). Same dispatch model as upstream's
// docker/volumes/functions/main/index.ts, reduced to what multibase needs: verify the project's HS256 JWT, then run
// /home/deno/functions/<name> in a user worker. No network imports here, so the container starts offline.
// deno-lint-ignore-file no-explicit-any
declare const EdgeRuntime: any;

const JWT_SECRET = Deno.env.get('JWT_SECRET') ?? '';
const VERIFY_JWT = Deno.env.get('VERIFY_JWT') !== 'false';
const NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const enc = new TextEncoder();

const hmacKey = await crypto.subtle.importKey('raw', enc.encode(JWT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);

function fromB64Url(s: string): Uint8Array {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// Time claims of an already signature-checked token. A claim that is present must be a finite number: a string, null or NaN is
// rejected, not read as "no expiry". exp must be in the future, nbf not in the future (seconds since the epoch).
// The block below is plain JavaScript on purpose: controlplane/test/functions-claims.test.ts extracts and runs it as is.
// claims:begin
const claimsValid = (claims /* : any */, now /* : number */) => {
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return false;
  if ('exp' in claims && !(typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > now)) return false;
  if ('nbf' in claims && !(typeof claims.nbf === 'number' && Number.isFinite(claims.nbf) && claims.nbf <= now)) return false;
  return true;
};
// claims:end

// true only for a well-formed HS256 token signed with this project's secret and not expired
async function validJwt(token: string): Promise<boolean> {
  if (JWT_SECRET === '') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromB64Url(parts[0])));
    if (header.alg !== 'HS256') return false;
    const ok = await crypto.subtle.verify('HMAC', hmacKey, fromB64Url(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return false;
    const claims = JSON.parse(new TextDecoder().decode(fromB64Url(parts[1])));
    return claimsValid(claims, Math.floor(Date.now() / 1000));
  } catch {
    return false;
  }
}

function tokenOf(req: Request): string | null {
  const auth = (req.headers.get('authorization') ?? '').trim().split(/\s+/);
  if (auth.length === 2 && auth[0].toLowerCase() === 'bearer') return auth[1];
  return req.headers.get('apikey');
}

const fail = (status: number, code: string, message: string) =>
  Response.json({ code, message }, { status, headers: { 'sb-error-code': code, 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'sb-error-code' } });

Deno.serve(async (req: Request) => {
  const name = new URL(req.url).pathname.split('/')[1] ?? '';

  // OPTIONS is answered here and never reaches a user worker: it carries no JWT, so forwarding it would run any function unauthenticated.
  // Same answer as the gateway's preflight (caddy.ts), whatever the path, before any function lookup.
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': req.headers.get('access-control-request-headers') ?? '',
        'Access-Control-Max-Age': '86400',
        Vary: 'Access-Control-Request-Headers',
      },
    });
  }

  // every other method (HEAD included) needs a valid JWT before the function name is even looked at, so names cannot be probed without a key
  if (VERIFY_JWT) {
    const token = tokenOf(req);
    if (!token) return fail(401, 'UNAUTHORIZED_NO_AUTH_HEADER', 'Missing authorization header');
    if (!(await validJwt(token))) return fail(401, 'UNAUTHORIZED_LEGACY_JWT', 'Invalid JWT');
  }

  if (!NAME_RE.test(name) || name === 'main') return fail(404, 'NOT_FOUND', 'Requested function was not found');
  const servicePath = `/home/deno/functions/${name}`;
  try {
    if (!(await Deno.stat(servicePath)).isDirectory) return fail(404, 'NOT_FOUND', 'Requested function was not found');
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return fail(404, 'NOT_FOUND', 'Requested function was not found');
    return fail(503, 'BOOT_ERROR', 'Function failed to start (please check logs)');
  }

  try {
    const worker = await EdgeRuntime.userWorkers.create({
      servicePath,
      memoryLimitMb: 256,
      workerTimeoutMs: 120_000,
      noModuleCache: true,
      forceCreate: true, // a fresh worker per request, so a redeployed function is served at once
      envVars: Object.entries({ ...Deno.env.toObject(), SUPABASE_FUNCTION_SLUG: name }),
    });
    return await worker.fetch(req);
  } catch (e) {
    console.error(`function ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    return fail(500, 'EDGE_FUNCTION_ERROR', 'Function exited due to an error (please check logs)');
  }
});
