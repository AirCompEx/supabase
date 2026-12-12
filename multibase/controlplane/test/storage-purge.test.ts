import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { method: string; path: string }[] = [];
let answer: (method: string, path: string) => { status: number; body: string };

vi.mock('../src/http.js', async (orig) => ({
  ...(await orig<typeof import('../src/http.js')>()),
  httpCall: vi.fn(async (o: { method?: string; path: string }) => {
    calls.push({ method: o.method ?? 'GET', path: o.path });
    return answer(o.method ?? 'GET', o.path);
  }),
}));

const { StorageAdmin } = await import('../src/storage.js');
const ref = 'abcdefghij';
const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
const storage = () => new StorageAdmin('k', 'localhost');

beforeEach(() => {
  calls.length = 0;
});

describe('hasTenant: exists / confirmed missing / indeterminate (throws)', () => {
  // GET /tenants/<ref> on the admin port, measured live 2026-12-12: an unknown tenant is HTTP 404 with an EMPTY body
  it('200 is a tenant; an empty 404 is a confirmed absence', async () => {
    answer = () => json(200, { id: ref });
    await expect(storage().hasTenant(ref)).resolves.toBe(true);
    answer = () => ({ status: 404, body: '' });
    await expect(storage().hasTenant(ref)).resolves.toBe(false);
  });

  it.each([
    ['500', json(500, { error: 'boom' })],
    ['502 from a proxy', { status: 502, body: '<html>bad gateway</html>' }],
    ['401', json(401, { error: 'Unauthorized' })],
    ['a 404 with a body (a missing route, not a missing tenant)', json(404, { message: 'Route GET:/tenants/x not found' })],
    ['a 204', { status: 204, body: '' }],
  ])('%s is indeterminate and throws instead of answering "no tenant"', async (_label, res) => {
    answer = () => res;
    await expect(storage().hasTenant(ref)).rejects.toThrow(/storage tenant lookup/);
  });

  it('registerTenant does not POST a new tenant on an indeterminate lookup', async () => {
    answer = () => json(500, {});
    await expect(storage().registerTenant({ ref, anonKey: 'a', serviceKey: 's', jwtSecret: 'j', databaseUrl: 'u' })).rejects.toThrow(/storage tenant lookup/);
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });
});

describe('Storage purge fails closed (data rights: teardown deletes tenant and database right after)', () => {
  // what storage-api v1.96.0 really answers for an unknown tenant (probed live 2026-12-12)
  const missing = json(400, { statusCode: '400', error: 'TenantNotFound', message: `Missing tenant config for tenant ${ref}`, code: 'TenantNotFound' });

  it('a tenant Storage says it does not have is an empty project (idempotent re-run)', async () => {
    answer = () => missing;
    await expect(storage().purgeObjects(ref, 'svc')).resolves.toBe(0);
    expect(calls).toEqual([{ method: 'GET', path: '/bucket' }]);
  });

  it.each([
    ['400 for anything but TenantNotFound (bad request)', json(400, { error: 'Bad Request', message: 'invalid input' })],
    ['400 with an unparsable body', { status: 400, body: '<html>proxy error</html>' }],
    ['400 TenantNotFound for another tenant or a malformed host', json(400, { error: 'TenantNotFound', message: 'Invalid tenant id' })],
    ['404 without the tenant statement', json(404, { error: 'Not Found' })],
    ['500', json(500, { error: 'boom' })],
    ['401', json(401, { error: 'Unauthorized' })],
    ['an empty 404', { status: 404, body: '' }],
  ])('%s throws, so the delete stays DELETING and is retried', async (_label, res) => {
    answer = () => res;
    await expect(storage().purgeObjects(ref, 'svc')).rejects.toThrow(/storage list buckets failed/);
  });

  it('an empty project (200 []) purges nothing; buckets are emptied then deleted', async () => {
    answer = () => json(200, []);
    await expect(storage().purgeObjects(ref, 'svc')).resolves.toBe(0);
    calls.length = 0;
    answer = (m, p) => (m === 'GET' ? json(200, [{ id: 'docs' }]) : json(200, { message: 'ok', path: p }));
    await expect(storage().purgeObjects(ref, 'svc')).resolves.toBe(1);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /bucket', 'POST /bucket/docs/empty', 'DELETE /bucket/docs']);
  });

  it.each([
    ['a 200 with a body that is not JSON', { status: 200, body: '<html>proxy</html>' }],
    ['a 200 with an empty body', { status: 200, body: '' }],
    ['a 200 with JSON null', { status: 200, body: 'null' }],
    ['a 200 with an object instead of an array', json(200, { buckets: [] })],
    ['a 200 array holding a non-object', json(200, ['docs'])],
    ['a 200 array of objects without an id', json(200, [{ name: 'docs' }])],
    ['a 200 array whose id is not a string', json(200, [{ id: 7 }])],
    ['a 200 array with an empty id', json(200, [{ id: '' }])],
  ])('%s is not an empty project: purge throws and touches no bucket', async (_label, res) => {
    answer = () => res;
    await expect(storage().purgeObjects(ref, 'svc')).rejects.toThrow(/storage bucket list is not an array of buckets/);
    expect(calls).toEqual([{ method: 'GET', path: '/bucket' }]);
  });

  it('a failing empty step throws instead of reporting success', async () => {
    answer = (m, p) => (m === 'GET' ? json(200, [{ id: 'docs' }]) : p.endsWith('/empty') ? json(500, { error: 'x' }) : json(200, {}));
    await expect(storage().purgeObjects(ref, 'svc')).rejects.toThrow(/empty bucket docs failed/);
  });
});
