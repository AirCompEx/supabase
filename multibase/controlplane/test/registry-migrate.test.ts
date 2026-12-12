import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { encryptSecrets, encryptSecretsLegacy, isLegacyBlob, newProjectSecrets } from '../src/crypto.js';
import { Registry } from '../src/registry.js';

const keys = new Map([[1, Buffer.alloc(32, 7)]]);

// the three statements the migration touches, on an in-memory table
function fakeDb(rows: Map<string, { ref: string; secrets: Buffer }>) {
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT * FROM projects ORDER')) return { rows: [...rows.values()].map((r) => ({ ...r })), rowCount: rows.size };
    if (sql.startsWith('SELECT * FROM projects WHERE ref')) {
      const r = rows.get(params[0] as string);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE projects SET secrets = $3')) {
      const r = rows.get(params[0] as string);
      if (!r || !r.secrets.equals(params[1] as Buffer)) return { rows: [], rowCount: 0 };
      r.secrets = params[2] as Buffer;
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected SQL ${sql}`);
  };
  return { registry: { query } } as never;
}

const lockOf = () => {
  const order: string[] = [];
  return { order, lock: async <T>(ref: string, fn: () => Promise<T>): Promise<T> => (order.push(ref), fn()) };
};

const MIGRATE = { migrateLegacy: true };

describe('Registry.migrateSecrets: legacy (v1) blobs need the explicit operator flag', () => {
  it('a v1 blob at startup without the flag refuses to start, names the flag, leaves the row untouched, and is never read', async () => {
    const v1 = encryptSecretsLegacy(keys, 1, newProjectSecrets());
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: v1 }]]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    const lock = lockOf();
    await expect(reg.migrateSecrets(lock.lock, { migrateLegacy: false })).rejects.toThrow(/MULTIBASE_MIGRATE_LEGACY_SECRETS=1/);
    await expect(reg.migrateSecrets(lock.lock)).rejects.toThrow(/MULTIBASE_MIGRATE_LEGACY_SECRETS=1/); // default is off
    expect(rows.get('aaaaaaaaaa')!.secrets.equals(v1)).toBe(true); // not re-sealed
    expect(lock.order).toEqual([]);
    expect(() => reg.secretsOf({ ref: 'aaaaaaaaaa', secrets: v1 } as never)).toThrow(/pre-v2/); // legacy is refused before and after
  });

  it('the refusal message carries refs and the flag, never secret material', async () => {
    const s = newProjectSecrets();
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, s) }]]);
    const msg = await new Registry(fakeDb(rows), keys, 1).migrateSecrets(lockOf().lock).then(() => '', (e: Error) => e.message);
    expect(msg).toContain('aaaaaaaaaa');
    expect(msg).not.toContain(s.jwt_secret);
    expect(msg).not.toContain(s.passwords.auth);
  });

  it('with the flag the v1 blob is migrated, and from then on v1 is refused again', async () => {
    const s = newProjectSecrets();
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, s) }]]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    expect(await reg.migrateSecrets(lockOf().lock, MIGRATE)).toBe(1);
    expect(isLegacyBlob(rows.get('aaaaaaaaaa')!.secrets)).toBe(false);
    expect(reg.secretsOf({ ref: 'aaaaaaaaaa', secrets: rows.get('aaaaaaaaaa')!.secrets } as never)).toEqual(s);
    expect(() => reg.secretsOf({ ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, newProjectSecrets()) } as never)).toThrow(/pre-v2/);
  });

  it('a registry with no v1 blob starts without the flag, and legacy stays refused', async () => {
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecrets(keys, 1, 'aaaaaaaaaa', newProjectSecrets()) }]]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    expect(await reg.migrateSecrets(lockOf().lock)).toBe(0);
    expect(() => reg.secretsOf({ ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, newProjectSecrets()) } as never)).toThrow(/pre-v2/);
  });

  it('a registry writer planting a v1 blob in a live row on a later restart is refused, not re-sealed under that ref', async () => {
    const rows = new Map([
      ['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecrets(keys, 1, 'aaaaaaaaaa', newProjectSecrets()) }],
      ['bbbbbbbbbb', { ref: 'bbbbbbbbbb', secrets: encryptSecretsLegacy(keys, 1, newProjectSecrets()) }], // copied from elsewhere
    ]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    await expect(reg.migrateSecrets(lockOf().lock)).rejects.toThrow(/refusing to start/);
    expect(isLegacyBlob(rows.get('bbbbbbbbbb')!.secrets)).toBe(true);
  });

  it('a v2 blob moved between refs fails, with or without the flag', async () => {
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecrets(keys, 1, 'aaaaaaaaaa', newProjectSecrets()) }]]);
    for (const opts of [undefined, MIGRATE]) {
      const reg = new Registry(fakeDb(rows), keys, 1);
      await reg.migrateSecrets(lockOf().lock, opts);
      expect(() => reg.secretsOf({ ref: 'bbbbbbbbbb', secrets: rows.get('aaaaaaaaaa')!.secrets } as never)).toThrow();
    }
  });
});

describe('Registry.migrateSecrets', () => {
  it('re-seals v1 rows as v2 bound to their ref, under the lock, and is idempotent', async () => {
    const s1 = newProjectSecrets();
    const s2 = newProjectSecrets();
    const rows = new Map([
      ['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, s1) }],
      ['bbbbbbbbbb', { ref: 'bbbbbbbbbb', secrets: encryptSecrets(keys, 1, 'bbbbbbbbbb', s2) }],
    ]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    const asRow = (ref: string) => ({ ref, secrets: rows.get(ref)!.secrets }) as never;
    expect(() => reg.secretsOf(asRow('aaaaaaaaaa'))).toThrow(/pre-v2/); // never readable outside the migration

    const l = lockOf();
    expect(await reg.migrateSecrets(l.lock, MIGRATE)).toBe(1);
    expect(l.order).toEqual(['aaaaaaaaaa']); // only v1 rows are locked and touched
    expect([...rows.values()].some((r) => isLegacyBlob(r.secrets))).toBe(false);
    expect(reg.secretsOf(asRow('aaaaaaaaaa'))).toEqual(s1); // same secrets, now bound
    expect(reg.secretsOf(asRow('bbbbbbbbbb'))).toEqual(s2);
    expect(await reg.migrateSecrets(l.lock, MIGRATE)).toBe(0); // second start: nothing to do
  });

  it('after the migration a v2 blob moved to another project fails, and a v1 blob is refused outright', async () => {
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecrets(keys, 1, 'aaaaaaaaaa', newProjectSecrets()) }]]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    await reg.migrateSecrets(lockOf().lock);
    expect(() => reg.secretsOf({ ref: 'bbbbbbbbbb', secrets: rows.get('aaaaaaaaaa')!.secrets } as never)).toThrow(); // A's blob in B's row
    expect(() => reg.secretsOf({ ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, newProjectSecrets()) } as never)).toThrow(/pre-v2/);
  });

  it('does not overwrite a row changed under it (compare-and-set on the old blob)', async () => {
    const rows = new Map([['aaaaaaaaaa', { ref: 'aaaaaaaaaa', secrets: encryptSecretsLegacy(keys, 1, newProjectSecrets()) }]]);
    const reg = new Registry(fakeDb(rows), keys, 1);
    const changed = encryptSecretsLegacy(keys, 1, newProjectSecrets());
    // a concurrent writer replaces the blob between the migration's read and its write
    const lock = async <T>(_ref: string, fn: () => Promise<T>): Promise<T> => {
      const p = fn();
      rows.get('aaaaaaaaaa')!.secrets = changed;
      return p;
    };
    await expect(reg.migrateSecrets(lock, MIGRATE)).rejects.toThrow(/still in the pre-v2 format/);
    expect(rows.get('aaaaaaaaaa')!.secrets.equals(changed)).toBe(true);
  });
});

describe('MULTIBASE_MIGRATE_LEGACY_SECRETS', () => {
  const base = { MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 't', STORAGE_ADMIN_KEY: 'k' };
  it('is off unless exactly "1"', () => {
    expect(loadConfig(base).migrateLegacySecrets).toBe(false);
    expect(loadConfig({ ...base, MULTIBASE_MIGRATE_LEGACY_SECRETS: '' }).migrateLegacySecrets).toBe(false);
    expect(loadConfig({ ...base, MULTIBASE_MIGRATE_LEGACY_SECRETS: 'true' }).migrateLegacySecrets).toBe(false);
    expect(loadConfig({ ...base, MULTIBASE_MIGRATE_LEGACY_SECRETS: '1' }).migrateLegacySecrets).toBe(true);
  });
});
