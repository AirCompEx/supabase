import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/http.js', async (orig) => ({
  ...(await orig<typeof import('../src/http.js')>()),
  httpCall: vi.fn(async () => ({ status: 200, body: '{}' })), // GoTrue
}));

const { eraseUser } = await import('../src/erasure.js');
const { Provisioner } = await import('../src/provision.js');
const { StorageFiles } = await import('../src/storage-files.js');
const { loadConfig } = await import('../src/config.js');
const { newProjectSecrets } = await import('../src/crypto.js');
type ProjectRow = import('../src/registry.js').ProjectRow;

const ref = 'abcdefghij';
const alice = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const bob = '1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e';
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' });
const secrets = newProjectSecrets();
const row = { ref, name: 'n', status: 'ACTIVE', realtime: 'off', storage: 'shared', functions: 'off', pooler: 'off', secrets: Buffer.alloc(0), created_at: new Date(), updated_at: new Date() } as ProjectRow;
const HOUR = 3_600_000;
const version = (n: number): string => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const upload = (n: number): string => `${String(n).repeat(8)}-2222-4222-8222-222222222222`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// the measured layout of storage-api v1.96.0's file backend
function volume() {
  const dir = mkdtempSync(join(tmpdir(), 'mb-uploads-'));
  dirs.push(dir);
  const write = (path: string, content: string, ageMs = 0): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(join(dir, path), at, at);
  };
  // a resumable upload: <version> holds what arrived, <version>.json the declared size and creation time (and no user anywhere)
  const tus = (name: string, v: number, o: { size: number; sent: string; ageMs: number; idleMs?: number }): string => {
    const base = `local/${ref}/docs/${name}/${version(v)}`;
    write(base, o.sent, o.idleMs ?? o.ageMs);
    write(`${base}.json`, JSON.stringify({ id: `${ref}/docs/${name}/${version(v)}`, size: o.size, creation_date: new Date(Date.now() - o.ageMs).toISOString() }), o.ageMs);
    return base;
  };
  const part = (n: number, name: string, of = ref): string => {
    const path = `multiparts/${upload(n)}/local/${of}/docs/${name}/${version(n)}/part-1`;
    write(path, 'partial');
    return path;
  };
  return { files: new StorageFiles(dir), tus, part, has: (p: string) => existsSync(join(dir, p)) };
}

describe('resumable uploads that can no longer be finished', () => {
  it('are removed (data and sidecar); a live one, a finished one and a still-written one stay', async () => {
    const v = volume();
    const expired = v.tus('old.bin', 1, { size: 8, sent: 'abc', ageMs: 3 * HOUR });
    const live = v.tus('new.bin', 2, { size: 8, sent: 'abc', ageMs: 60_000 });
    const finished = v.tus('done.bin', 3, { size: 3, sent: 'abc', ageMs: 5 * HOUR });
    const writing = v.tus('slow.bin', 4, { size: 8, sent: 'abc', ageMs: 3 * HOUR, idleMs: 1000 });
    const left = await v.files.removeExpiredUploads(ref);
    expect(v.has(expired)).toBe(false);
    expect(v.has(`${expired}.json`)).toBe(false);
    expect(v.has(`local/${ref}/docs/old.bin`)).toBe(false);
    for (const kept of [live, finished, writing]) expect(v.has(kept) && v.has(`${kept}.json`)).toBe(true);
    expect(left.pending).toBe(2);
    expect(left.goneBy!.getTime()).toBeGreaterThan(Date.now() + HOUR - 120_000);
  });
});

// Postgres of one project: the multipart upload records (owner per upload and per part)
function world(uploads: { id: string; owner: string }[]) {
  const records = new Map(uploads.map((u) => [u.id, u.owner]));
  const logins: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('to_regclass')) return { rows: [{ ok: true }], rowCount: 1 };
    if (sql.includes('storage.s3_multipart_uploads')) {
      const mine = [...records].filter(([, owner]) => params.length === 0 || owner === params[0]).map(([id]) => ({ id }));
      if (sql.startsWith('DELETE')) for (const m of mine) records.delete(m.id);
      return { rows: mine, rowCount: mine.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const db = {
    // the project database exists
    admin: { query: async (sql: string) => ({ rows: [], rowCount: sql.startsWith('SELECT 1 FROM pg_database') ? 1 : 0 }) },
    asAdmin: async () => {
      throw new Error('a superuser session on a tenant database');
    },
    withClient: async (user: string, _p: string, _d: string, fn: (c: { query: typeof query }) => Promise<unknown>) => {
      logins.push(user);
      return fn({ query });
    },
  };
  return { db, records, logins };
}

describe('user erasure and unfinished uploads', () => {
  it("removes that user's multipart uploads (records and parts), leaves the other user's, and says which resumable uploads cannot be attributed", async () => {
    const v = volume();
    const w = world([{ id: upload(5), owner: alice }, { id: upload(6), owner: bob }]);
    const hers = v.part(5, 'alice.bin');
    const his = v.part(6, 'bob.bin');
    const expired = v.tus('somebody-old.bin', 1, { size: 8, sent: 'abc', ageMs: 3 * HOUR });
    const live = v.tus('somebody-new.bin', 2, { size: 8, sent: 'abc', ageMs: 60_000 });
    const storage = { deleteObjects: async () => undefined };

    const res = await eraseUser({ cfg, db: w.db as never, storage: storage as never, storageFiles: v.files }, row, secrets, alice);

    expect([...w.records.keys()]).toEqual([upload(6)]);
    expect(v.has(hers)).toBe(false);
    expect(v.has(`multiparts/${upload(5)}`)).toBe(false);
    expect(v.has(his)).toBe(true);
    expect(v.has(expired)).toBe(false); // nobody can resume it any more
    expect(v.has(live)).toBe(true); // may be another user's upload in progress
    expect(res.unattributed_uploads).toEqual({ count: 1, removed_by: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(w.logins).toContain(`stor_${ref}`);
  });
});

describe('project delete with a pending multipart upload', () => {
  it('drops the upload records before emptying the buckets (Storage refuses to delete a referenced bucket)', async () => {
    const w = world([{ id: upload(5), owner: alice }]);
    const removed: string[] = [];
    const storage = {
      available: async () => true,
      hasTenant: async () => true,
      purgeObjects: async () => {
        if (w.records.size > 0) throw new Error('storage delete bucket docs failed (400): ResourceReferenced');
      },
      deleteTenant: async () => undefined,
    };
    const deps = {
      cfg,
      db: w.db,
      registry: { get: async () => ({ ...row, status: 'DELETING' }), secretsOf: () => secrets, remove: async (r: string) => void removed.push(r) },
      caddy: { removeRoute: async () => undefined },
      docker: { remove: async () => undefined },
      functionsStore: { removeProject: async () => undefined },
      storageFiles: { removeProject: async () => undefined },
      storage,
    };
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await new Provisioner(deps as never).runDelete(ref);
    expect(removed).toEqual([ref]);
  });
});
