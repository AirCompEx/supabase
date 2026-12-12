import { httpCall, parseJson } from './http.js';

export interface TenantInput {
  ref: string;
  anonKey: string;
  serviceKey: string;
  jwtSecret: string;
  databaseUrl: string;
}

interface Bucket {
  id: string;
}

function asBuckets(parsed: unknown): Bucket[] {
  const ok = Array.isArray(parsed) && parsed.every((b: unknown) => typeof b === 'object' && b !== null && typeof (b as { id?: unknown }).id === 'string' && (b as { id: string }).id.length > 0);
  if (!ok) throw new Error(`storage bucket list is not an array of buckets: ${JSON.stringify(parsed)?.slice(0, 200) ?? 'unparsable'}`);
  return parsed as Bucket[];
}

export function isTenantMissing(res: { status: number; body: string }, ref: string): boolean {
  if (res.status !== 400 && res.status !== 404) return false;
  const j = parseJson(res.body) as { error?: unknown; message?: unknown } | undefined;
  return j?.error === 'TenantNotFound' && j.message === `Missing tenant config for tenant ${ref}`;
}

// Client for the shared multitenant storage-api: admin port 5001 (tenants), data port 5000 (objects).
export class StorageAdmin {
  constructor(
    private readonly adminKey: string,
    private readonly domain: string,
  ) {}

  private admin(method: string, path: string, body?: unknown) {
    return httpCall({ host: 'storage', port: 5001, method, path, headers: { apikey: this.adminKey }, ...(body === undefined ? {} : { body }) });
  }

  private data(method: string, path: string, serviceKey: string, ref: string, body?: unknown) {
    return httpCall({
      host: 'storage',
      port: 5000,
      method,
      path,
      headers: { authorization: `Bearer ${serviceKey}`, 'x-forwarded-host': `${ref}.${this.domain}` },
      ...(body === undefined ? {} : { body }),
      timeoutMs: 60_000,
    });
  }

  async available(): Promise<boolean> {
    try {
      const { status } = await httpCall({ host: 'storage', port: 5000, path: '/status', timeoutMs: 3000, discardBody: true });
      return status >= 200 && status < 300;
    } catch {
      return false;
    }
  }

  // Three answers: true (exists), false (Storage says it has no such tenant), throws (anything else: a 5xx, a proxy page, a 401, a 404
  // that is not the tenant answer). "false" lets the caller skip work and carry on, so only a confirmed absence may produce it: teardown
  // deletes the tenant and drops the database right after, and an unreachable lookup must not pass for "nothing to purge".
  // The admin port's answer for an unknown tenant is HTTP 404 with an empty body (measured live 2026-12-12, storage-api v1.96.0;
  // the DATA port answers 400 TenantNotFound instead, see isTenantMissing). A 404 with a body is a missing route, not a missing tenant.
  async hasTenant(ref: string): Promise<boolean> {
    const res = await this.admin('GET', `/tenants/${ref}`);
    if (res.status === 200) return true;
    if (res.status === 404 && res.body.trim() === '') return false;
    throw new Error(`storage tenant lookup ${ref} failed (${res.status}): ${res.body.slice(0, 200)}`);
  }

  async listTenants(): Promise<string[]> {
    const res = await this.admin('GET', '/tenants');
    if (res.status !== 200) throw new Error(`storage list tenants failed (${res.status})`);
    const rows = (parseJson(res.body) as { id: string }[] | undefined) ?? [];
    return rows.map((r) => r.id);
  }

  async registerTenant(t: TenantInput): Promise<void> {
    if (await this.hasTenant(t.ref)) {
      // tenants registered by an older release had image transformation off
      const patched = await this.admin('PATCH', `/tenants/${t.ref}`, { features: { imageTransformation: { enabled: true } } });
      if (patched.status !== 200 && patched.status !== 204) throw new Error(`storage update tenant ${t.ref} failed (${patched.status}): ${patched.body.slice(0, 300)}`);
      return;
    }
    const res = await this.admin('POST', `/tenants/${t.ref}`, {
      anonKey: t.anonKey,
      serviceKey: t.serviceKey,
      jwtSecret: t.jwtSecret,
      databaseUrl: t.databaseUrl,
      fileSizeLimit: 52428800,
      features: { imageTransformation: { enabled: true } },
    });
    if (res.status !== 201) throw new Error(`storage register tenant ${t.ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async deleteTenant(ref: string): Promise<void> {
    const res = await this.admin('DELETE', `/tenants/${ref}`);
    if (res.status !== 200 && res.status !== 204 && res.status !== 404) throw new Error(`storage delete tenant ${ref} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  // Empties and deletes every bucket through the API so the file backend removes the object files too.
  // Fails closed: a failed listing is not an empty project, because the caller deletes the tenant and database right after.
  // The only answer taken as "nothing to purge" is Storage's own statement that it has no such tenant (measured 2026-12-12 against
  // storage-api v1.96.0: an unknown tenant is HTTP 400 {"error":"TenantNotFound","message":"Missing tenant config for tenant <id>"};
  // a malformed host is the same code with "Invalid tenant id", which is a bug of ours and must not pass for "empty").
  async purgeObjects(ref: string, serviceKey: string): Promise<number> {
    const res = await this.data('GET', '/bucket', serviceKey, ref);
    if (isTenantMissing(res, ref)) return 0;
    if (res.status !== 200) throw new Error(`storage list buckets failed (${res.status}): ${res.body.slice(0, 200)}`);
    // a 200 whose body is not a list of buckets (malformed JSON, null, an object) is not an empty project: the caller deletes the
    // tenant and the database right after, so an unreadable answer must stop the teardown, not pass for "no buckets"
    const buckets = asBuckets(parseJson(res.body));
    for (const b of buckets) {
      const id = encodeURIComponent(b.id);
      const emptied = await this.data('POST', `/bucket/${id}/empty`, serviceKey, ref);
      if (emptied.status !== 200) throw new Error(`storage empty bucket ${b.id} failed (${emptied.status}): ${emptied.body.slice(0, 200)}`);
      const deleted = await this.data('DELETE', `/bucket/${id}`, serviceKey, ref);
      if (deleted.status !== 200) throw new Error(`storage delete bucket ${b.id} failed (${deleted.status}): ${deleted.body.slice(0, 200)}`);
    }
    return buckets.length;
  }

  async deleteObjects(ref: string, serviceKey: string, bucket: string, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const res = await this.data('DELETE', `/object/${encodeURIComponent(bucket)}`, serviceKey, ref, { prefixes: names });
    if (res.status !== 200) throw new Error(`storage delete objects in ${bucket} failed (${res.status}): ${res.body.slice(0, 200)}`);
  }
}
