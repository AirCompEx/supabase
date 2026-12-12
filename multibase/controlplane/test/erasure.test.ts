import { beforeEach, describe, expect, it, vi } from 'vitest';

// eraseUser against a fake database and a scripted GoTrue: what matters is the order of the steps and the text the SQL compares.
const events: string[] = [];
let gotrue: (path: string) => { status: number; body: string };
vi.mock('../src/http.js', async (orig) => ({
  ...(await orig<typeof import('../src/http.js')>()),
  httpCall: vi.fn(async (o: { method?: string; path: string }) => {
    events.push(`gotrue ${o.method} ${o.path}`);
    return gotrue(o.path);
  }),
}));

const { eraseUser, auditPurgeRefs, purgeAuditLogs } = await import('../src/erasure.js');
const { buildServer } = await import('../src/server.js');
const { loadConfig } = await import('../src/config.js');
const { newProjectSecrets } = await import('../src/crypto.js');
type ProjectRow = import('../src/registry.js').ProjectRow;

const ref = 'abcdefghij';
const lower = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const upper = lower.toUpperCase();
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' });
const secrets = newProjectSecrets();
const row = (over: Partial<ProjectRow> = {}): ProjectRow => ({ ref, name: 'n', status: 'ACTIVE', realtime: 'off', storage: 'shared', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date(), ...over });

// A fake Postgres: Storage objects the user owns (matched on text, so only the lower-case form finds them) and the auth tables.
function fakeWorld(opts: { stubborn?: boolean } = {}) {
  const objects: { bucket_id: string; name: string; owner: string }[] = [{ bucket_id: 'docs', name: 'a.txt', owner: lower }];
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM storage.objects')) {
      const mine = objects.filter((o) => o.owner === params[0]); // Postgres text comparison: case matters
      events.push(`list ${mine.length}`);
      return { rows: mine, rowCount: mine.length };
    }
    if (sql.includes('confdeltype')) return { rows: [{ table_name: 'scim_users', column_name: 'user_id' }], rowCount: 1 };
    if (sql.includes('information_schema.columns')) return { rows: [{ table_name: 'sessions' }, { table_name: 'scim_users' }], rowCount: 2 };
    if (sql.startsWith('DELETE FROM auth.')) {
      events.push(`delete ${sql.slice('DELETE FROM auth.'.length).split(' ')[0]}`);
      return { rows: [], rowCount: sql.includes('scim_users') && !events.some((e) => e.startsWith('gotrue')) ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const db = { asAdmin: async (_d: string, fn: (c: { query: typeof query }) => Promise<unknown>) => fn({ query }) };
  const deleted: string[][] = [];
  const storage = {
    deleteObjects: vi.fn(async (_r: string, _k: string, _b: string, names: string[]) => {
      events.push(`purge ${names.join(',')}`);
      deleted.push(names);
      if (opts.stubborn) return;
      for (const n of names) objects.splice(objects.findIndex((o) => o.name === n), 1);
    }),
  };
  return { objects, queries, db, storage, deleted };
}

beforeEach(() => {
  events.length = 0;
  gotrue = () => ({ status: 200, body: '{}' });
});

describe('eraseUser', () => {
  it('A1: an upper-case uuid is normalised: the lower-case objects are found, every SQL parameter and the GoTrue path are lower case', async () => {
    const w = fakeWorld();
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row(), secrets, upper);
    expect(res.storage_objects).toBe(1);
    expect(w.deleted).toEqual([['a.txt']]);
    expect(w.objects).toEqual([]);
    for (const q of w.queries) for (const p of q.params) expect(p).toBe(lower);
    expect(events).toContain(`gotrue DELETE /auth/v1/admin/users/${lower}`);
    expect(events.some((e) => e.includes(upper))).toBe(false);
  });

  it('A3: Storage is purged again after the GoTrue delete (an upload with the still-valid JWT in between is caught)', async () => {
    const w = fakeWorld();
    gotrue = () => {
      w.objects.push({ bucket_id: 'docs', name: 'late.txt', owner: lower }); // uploaded while the account was being deleted
      return { status: 200, body: '{}' };
    };
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row(), secrets, lower);
    expect(w.deleted).toEqual([['a.txt'], ['late.txt']]);
    expect(w.objects).toEqual([]);
    expect(res.storage_objects).toBe(2);
    const order = events.filter((e) => /^(purge|gotrue)/.test(e));
    expect(order).toEqual(['purge a.txt', `gotrue DELETE /auth/v1/admin/users/${lower}`, 'purge late.txt']);
  });

  it('A3: an object that survives the second pass fails the call, after the account is gone', async () => {
    const w = fakeWorld({ stubborn: true });
    await expect(eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row(), secrets, lower)).rejects.toThrow(/storage objects of the user remain/);
  });

  it('A3: with Storage off there is no Storage pass at all', async () => {
    const w = fakeWorld();
    await eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row({ storage: 'off' }), secrets, lower);
    expect(w.queries.some((q) => q.sql.includes('storage.objects'))).toBe(false);
  });

  it('A4: rows of a table whose FK to auth.users is ON DELETE SET NULL (auth.scim_users) are deleted BEFORE GoTrue deletes the user', async () => {
    const w = fakeWorld();
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row({ storage: 'off' }), secrets, lower);
    const before = events.indexOf('delete "scim_users"');
    const gone = events.findIndex((e) => e.startsWith('gotrue DELETE'));
    expect(before).toBeGreaterThanOrEqual(0);
    expect(before).toBeLessThan(gone);
    expect(res.auth_rows).toBe(1); // the pre-delete scim row; the later sweep finds nothing left
    const fkQuery = w.queries.find((q) => q.sql.includes('confdeltype'))!;
    expect(fkQuery.sql).toContain("confdeltype IN ('n', 'd')"); // generic: found in the catalog, not by table name
    expect(w.queries.some((q) => q.sql === 'DELETE FROM auth."scim_users" WHERE "user_id"::text = $1' && q.params[0] === lower)).toBe(true);
  });

  it('a GoTrue failure is reported (and 404, an already deleted user, is not one)', async () => {
    gotrue = () => ({ status: 500, body: 'boom' });
    const w = fakeWorld();
    await expect(eraseUser({ cfg, db: w.db as never, storage: w.storage as never }, row({ storage: 'off' }), secrets, lower)).rejects.toThrow(/GoTrue delete user failed \(500\)/);
    gotrue = () => ({ status: 404, body: '{}' });
    const res = await eraseUser({ cfg, db: fakeWorld().db as never, storage: w.storage as never }, row({ storage: 'off' }), secrets, lower);
    expect(res.auth_user_deleted).toBe(false);
  });
});

describe('DELETE /api/projects/:ref/users/:userId', () => {
  function server(rows: { status: string }[]) {
    const w = fakeWorld();
    let reads = 0;
    const p = {
      deps: { cfg, db: w.db, storage: w.storage, registry: { secretsOf: () => secrets }, health: {} },
      require: async () => row({ status: (rows[Math.min(reads++, rows.length - 1)]!.status as ProjectRow['status']) }),
      locked: <T>(_r: string, fn: () => Promise<T>) => fn(),
    };
    return { w, build: () => buildServer(p as never) };
  }
  const del = (app: Awaited<ReturnType<ReturnType<typeof server>['build']>>, id: string) =>
    app.inject({ method: 'DELETE', url: `/api/projects/${ref}/users/${id}`, headers: { authorization: 'Bearer tok' } });

  it('A1: accepts upper-case hex and erases the lower-case user', async () => {
    const s = server([{ status: 'ACTIVE' }]);
    const res = await del(await s.build(), upper);
    expect(res.statusCode).toBe(200);
    expect(res.json().storage_objects).toBe(1);
    expect(events).toContain(`gotrue DELETE /auth/v1/admin/users/${lower}`);
  });

  it('A2: the row is read again inside the lock; a project that stopped being ACTIVE while waiting for it is refused, nothing erased', async () => {
    const s = server([{ status: 'ACTIVE' }, { status: 'PAUSING' }]); // first read (fast refusal) ACTIVE, second (under the lock) not
    const res = await del(await s.build(), lower);
    expect(res.statusCode).toBe(409);
    expect(events.some((e) => e.startsWith('gotrue'))).toBe(false);
    expect(s.w.storage.deleteObjects).not.toHaveBeenCalled();
  });

  it('a project that is not ACTIVE is refused at once', async () => {
    const s = server([{ status: 'CREATING' }]);
    expect((await del(await s.build(), lower)).statusCode).toBe(409);
  });
});

describe('A5: audit-log purge reaches every row that may own a database, and a missing database is not an error', () => {
  it('includes FAILED, CREATING and DELETING rows', () => {
    const statuses = ['ACTIVE', 'PAUSED', 'PAUSING', 'RESUMING', 'CREATING', 'DELETING', 'FAILED'];
    expect(auditPurgeRefs(statuses.map((s, i) => ({ ref: `ref${i}`, status: s }) as never))).toEqual(statuses.map((_, i) => `ref${i}`));
  });

  it('a missing database (3D000) is logged at info only; another error is still an error', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const db = {
      asAdmin: async (database: string) => {
        if (database === 'app_aaaaaaaaaa') throw Object.assign(new Error('database "app_aaaaaaaaaa" does not exist'), { code: '3D000' });
        if (database === 'app_bbbbbbbbbb') throw Object.assign(new Error('permission denied'), { code: '42501' });
      },
    };
    await purgeAuditLogs(db as never, ['aaaaaaaaaa', 'bbbbbbbbbb']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('aaaaaaaaaa: skipped'));
    expect(err).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('bbbbbbbbbb: permission denied'));
    log.mockRestore();
    err.mockRestore();
  });
});
