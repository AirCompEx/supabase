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

const { eraseUser, purgeAuditLogs } = await import('../src/erasure.js');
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
// `remain`: tables whose rows are still there when looked at again (a trigger suppressed the DELETE or put rows back).
function fakeWorld(opts: { stubborn?: boolean; remain?: string[] } = {}) {
  const objects: { bucket_id: string; name: string; owner: string }[] = [{ bucket_id: 'docs', name: 'a.txt', owner: lower }];
  const queries: { sql: string; params: unknown[] }[] = [];
  const logins: { user: string; password: string; database: string; session: Record<string, unknown> }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM storage.objects')) {
      const mine = objects.filter((o) => o.owner === params[0]); // Postgres text comparison: case matters
      events.push(`list ${mine.length}`);
      return { rows: mine, rowCount: mine.length };
    }
    if (sql.includes('confdeltype')) return { rows: [{ table_name: 'scim_users', column_name: 'user_id' }], rowCount: 1 };
    if (sql.includes("a.attname = 'user_id'")) return { rows: [{ table_name: 'sessions' }, { table_name: 'scim_users' }], rowCount: 2 };
    if (sql.startsWith('DELETE FROM auth.')) {
      events.push(`delete ${sql.slice('DELETE FROM auth.'.length).split(' ')[0]}`);
      return { rows: [], rowCount: sql.includes('scim_users') && !events.some((e) => e.startsWith('gotrue')) ? 1 : 0 };
    }
    const still = (opts.remain ?? []).some((t) => new RegExp(`FROM auth\\."?${t}"? `).test(sql));
    return { rows: [], rowCount: still ? 1 : 0 };
  };
  const db = {
    asAdmin: vi.fn(async () => {
      throw new Error('a superuser session on a tenant database');
    }),
    withClient: async (user: string, password: string, database: string, fn: (c: { query: typeof query }) => Promise<unknown>, session: Record<string, unknown>) => {
      logins.push({ user, password, database, session });
      return fn({ query });
    },
  };
  const deleted: string[][] = [];
  const storage = {
    deleteObjects: vi.fn(async (_r: string, _k: string, _b: string, names: string[]) => {
      events.push(`purge ${names.join(',')}`);
      deleted.push(names);
      if (opts.stubborn) return;
      for (const n of names) objects.splice(objects.findIndex((o) => o.name === n), 1);
    }),
  };
  return { objects, queries, logins, db, storage, deleted };
}

const storageFiles = {
  removeStaleSidecars: vi.fn(async (r: string) => (events.push(`sidecars ${r}`), 0)),
  removeMultipartUploads: async () => undefined,
  removeExpiredUploads: async () => ({ removed: 0, pending: 0 }),
} as never;

beforeEach(() => {
  events.length = 0;
  gotrue = () => ({ status: 200, body: '{}' });
});

describe('eraseUser', () => {
  it('A1: an upper-case uuid is normalised: the lower-case objects are found, every SQL parameter and the GoTrue path are lower case', async () => {
    const w = fakeWorld();
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row(), secrets, upper);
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
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row(), secrets, lower);
    expect(w.deleted).toEqual([['a.txt'], ['late.txt']]);
    expect(w.objects).toEqual([]);
    expect(res.storage_objects).toBe(2);
    const order = events.filter((e) => /^(purge|gotrue)/.test(e));
    expect(order).toEqual(['purge a.txt', `gotrue DELETE /auth/v1/admin/users/${lower}`, 'purge late.txt']);
  });

  it('A3: an object that survives the second pass fails the call, after the account is gone', async () => {
    const w = fakeWorld({ stubborn: true });
    await expect(eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row(), secrets, lower)).rejects.toThrow(/storage objects of the user remain/);
  });

  it('A3: with Storage off there is no Storage pass at all', async () => {
    const w = fakeWorld();
    await eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row({ storage: 'off' }), secrets, lower);
    expect(w.queries.some((q) => q.sql.includes('storage.objects'))).toBe(false);
  });

  it('A4: rows of a table whose FK to auth.users is ON DELETE SET NULL (auth.scim_users) are deleted BEFORE GoTrue deletes the user', async () => {
    const w = fakeWorld();
    const res = await eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row({ storage: 'off' }), secrets, lower);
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
    await expect(eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row({ storage: 'off' }), secrets, lower)).rejects.toThrow(/GoTrue delete user failed \(500\)/);
    gotrue = () => ({ status: 404, body: '{}' });
    const res = await eraseUser({ cfg, db: fakeWorld().db as never, storage: w.storage as never, storageFiles }, row({ storage: 'off' }), secrets, lower);
    expect(res.auth_user_deleted).toBe(false);
  });
});

describe('Storage upload sidecars', () => {
  it('are swept once, after the GoTrue delete, and not for a project without Storage', async () => {
    const w = fakeWorld();
    await eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row(), secrets, lower);
    expect(events.filter((e) => e.startsWith('sidecars'))).toEqual([`sidecars ${ref}`]);
    expect(events.indexOf(`sidecars ${ref}`)).toBeGreaterThan(events.findIndex((e) => e.startsWith('gotrue')));
    events.length = 0;
    await eraseUser({ cfg, db: fakeWorld().db as never, storage: w.storage as never, storageFiles }, row({ storage: 'off' }), secrets, lower);
    expect(events.filter((e) => e.startsWith('sidecars'))).toEqual([]);
  });
});

describe('erasure never runs on a superuser session: the tables carry the project owner\'s triggers', () => {
  const run = (w: ReturnType<typeof fakeWorld>, over: Partial<ProjectRow> = {}) => eraseUser({ cfg, db: w.db as never, storage: w.storage as never, storageFiles }, row(over), secrets, lower);

  it('logs in as auth_<ref> for auth.* and stor_<ref> for storage.objects, with their own passwords; asAdmin is never called', async () => {
    const w = fakeWorld();
    await run(w);
    expect(w.db.asAdmin).not.toHaveBeenCalled();
    expect([...new Set(w.logins.map((l) => `${l.user} ${l.password} ${l.database}`))].sort()).toEqual(
      [`auth_${ref} ${secrets.passwords.auth} app_${ref}`, `stor_${ref} ${secrets.passwords.stor} app_${ref}`].sort(),
    );
    for (const l of w.logins) expect(l.session).toMatchObject({ application_name: 'multibase-erasure', options: expect.stringContaining('row_security=off') });
    expect(w.queries.some((q) => /information_schema|SET (LOCAL )?ROLE/i.test(q.sql))).toBe(false);
  });

  it('a row that survives the sweep (suppressed or re-inserted by a trigger) fails the call', async () => {
    await expect(run(fakeWorld({ remain: ['sessions'] }))).rejects.toThrow(/remain after erasure in auth: sessions$/);
    await expect(run(fakeWorld({ remain: ['audit_log_entries'] }))).rejects.toThrow(/remain after erasure in auth: audit_log_entries$/);
    await expect(run(fakeWorld({ remain: ['users'] }))).rejects.toThrow(/remain after erasure in auth: users$/);
  });

  it('a surviving SET NULL row fails the call BEFORE GoTrue deletes the user, while the row can still be found', async () => {
    await expect(run(fakeWorld({ remain: ['scim_users'] }))).rejects.toThrow(/remain in auth\.scim_users/);
    expect(events.some((e) => e.startsWith('gotrue'))).toBe(false);
  });
});

describe('DELETE /api/projects/:ref/users/:userId', () => {
  function server(rows: { status: string }[]) {
    const w = fakeWorld();
    let reads = 0;
    const p = {
      deps: { cfg, db: w.db, storage: w.storage, registry: { secretsOf: () => secrets }, health: {}, storageFiles },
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
  const statuses = ['ACTIVE', 'PAUSED', 'PAUSING', 'RESUMING', 'CREATING', 'DELETING', 'FAILED'];
  const refs = statuses.map((_, i) => `${String.fromCharCode(97 + i).repeat(10)}`);
  const rows = statuses.map((status, i) => row({ ref: refs[i]!, status: status as ProjectRow['status'] }));
  const registry = { secretsOf: () => secrets };

  function world(opts: { closed?: string[]; fail?: string[]; remain?: string[] } = {}) {
    const logins: string[] = [];
    const sql: string[] = [];
    const db = {
      asAdmin: vi.fn(),
      admin: { query: async (_s: string, p: string[]) => ({ rows: [], rowCount: (opts.closed ?? []).includes(p[0]!) ? 0 : 1 }) },
      withClient: async (user: string, password: string, database: string, fn: (c: unknown) => Promise<unknown>) => {
        logins.push(`${user} ${database} ${password === secrets.passwords.auth}`);
        if ((opts.fail ?? []).includes(database)) throw Object.assign(new Error('permission denied'), { code: '42501' });
        return fn({
          query: async (s: string) => {
            sql.push(s);
            if (s.includes('AS cutoff')) return { rows: [{ cutoff: '2026-01-01' }], rowCount: 1 };
            return { rows: [], rowCount: s.startsWith('SELECT 1') && (opts.remain ?? []).includes(database) ? 1 : 0 };
          },
        });
      },
    };
    return { db, logins, sql };
  }

  it('every status is purged, logged in as auth_<ref> and never as the superuser', async () => {
    const w = world();
    await purgeAuditLogs(w.db as never, registry, rows);
    expect(w.logins).toEqual(refs.map((r) => `auth_${r} app_${r} true`));
    expect(w.db.asAdmin).not.toHaveBeenCalled();
    expect(w.sql.filter((s) => s.startsWith('DELETE FROM auth.audit_log_entries'))).toHaveLength(refs.length);
  });

  it('a missing or closed database is logged at info only; errors and left-over entries are errors and do not stop the others', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const w = world({ closed: [`app_${refs[0]}`], fail: [`app_${refs[1]}`], remain: [`app_${refs[2]}`] });
    await purgeAuditLogs(w.db as never, registry, rows.slice(0, 4));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`${refs[0]}: skipped`));
    expect(err.mock.calls.map((c) => String(c[0]))).toEqual([
      `[audit-purge] ${refs[1]}: permission denied`,
      `[audit-purge] ${refs[2]}: audit entries older than 90 days remain after deletion`,
    ]);
    expect(w.logins).toHaveLength(3); // none for the closed database
    log.mockRestore();
    err.mockRestore();
  });
});
