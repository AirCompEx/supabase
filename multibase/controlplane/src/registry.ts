import type { Db } from './db.js';
import { type KeyRing, type ProjectSecrets, decryptSecrets, encryptSecrets, isLegacyBlob, keyIdOf, randomHex } from './crypto.js';

export type Status = 'CREATING' | 'ACTIVE' | 'PAUSING' | 'PAUSED' | 'RESUMING' | 'DELETING' | 'FAILED';
export type Flag3 = 'off' | 'shared' | 'dedicated';

export interface ProjectRow {
  ref: string;
  name: string;
  status: Status;
  realtime: Flag3;
  storage: Flag3;
  functions: 'off' | 'dedicated';
  pooler: 'off' | 'shared';
  secrets: Buffer;
  created_at: Date;
  updated_at: Date;
}

export interface NewProject {
  ref: string;
  name: string;
  realtime: Flag3;
  storage: Flag3;
  functions: 'off' | 'dedicated';
  pooler: 'off' | 'shared';
  secrets: ProjectSecrets;
}

export class Registry {
  constructor(
    private readonly db: Db,
    private readonly keys: KeyRing,
    private readonly activeKeyId: number,
  ) {}

  async insert(p: NewProject): Promise<ProjectRow> {
    const blob = encryptSecrets(this.keys, this.activeKeyId, p.ref, p.secrets);
    const res = await this.db.registry.query<ProjectRow>(
      `INSERT INTO projects (ref, name, status, realtime, storage, functions, pooler, secrets)
       VALUES ($1, $2, 'CREATING', $3, $4, $5, $6, $7) RETURNING *`,
      [p.ref, p.name, p.realtime, p.storage, p.functions, p.pooler, blob],
    );
    return one(res.rows);
  }

  async get(ref: string): Promise<ProjectRow | undefined> {
    const res = await this.db.registry.query<ProjectRow>('SELECT * FROM projects WHERE ref = $1', [ref]);
    return res.rows[0];
  }

  async list(): Promise<ProjectRow[]> {
    const res = await this.db.registry.query<ProjectRow>('SELECT * FROM projects ORDER BY created_at');
    return res.rows;
  }

  async setStatus(ref: string, status: Status): Promise<void> {
    await this.db.registry.query('UPDATE projects SET status = $2, updated_at = now() WHERE ref = $1', [ref, status]);
  }

  // Compare-and-set: moves the row only while it is still in `from`. Every completion of a background sequence (create, pause, resume,
  // rollback) goes through this, so a DELETE accepted meanwhile (DELETING) is never overwritten. Returns whether the row moved.
  async setStatusIf(ref: string, from: Status | Status[], to: Status): Promise<boolean> {
    const res = await this.db.registry.query('UPDATE projects SET status = $3, updated_at = now() WHERE ref = $1 AND status = ANY($2::text[])', [ref, Array.isArray(from) ? from : [from], to]);
    return (res.rowCount ?? 0) > 0;
  }

  async setPooler(ref: string, pooler: 'off' | 'shared'): Promise<void> {
    await this.db.registry.query('UPDATE projects SET pooler = $2, updated_at = now() WHERE ref = $1', [ref, pooler]);
  }

  // Rows sealed by an older release lack secrets added later (the pooler and Studio roles' passwords): add them and re-seal.
  async backfillSecrets(row: ProjectRow): Promise<ProjectSecrets> {
    const s = this.secretsOf(row);
    if (s.passwords.pool && s.passwords.dash) return s;
    const filled: ProjectSecrets = { ...s, passwords: { ...s.passwords, pool: s.passwords.pool || randomHex(24), dash: s.passwords.dash || randomHex(24) } };
    await this.db.registry.query('UPDATE projects SET secrets = $2 WHERE ref = $1', [row.ref, encryptSecrets(this.keys, this.activeKeyId, row.ref, filled)]);
    return filled;
  }

  // v1 blobs (sealed before the project binding, no associated data) are readable ONLY inside migrateSecrets and only when the
  // operator asked for it; otherwise a registry writer could plant an old blob in another project's row and have it accepted.
  private allowLegacy = false;

  // Startup migration of v1 rows to v2 (bound to their ref). Legacy blobs are accepted only with `migrateLegacy` (the operator flag
  // MULTIBASE_MIGRATE_LEGACY_SECRETS=1); if any exist without it, startup is refused and the message names the flag (never secrets).
  // Each row is handled under `lock` (the project's lifecycle lock) and written compare-and-set on the old blob, so a concurrent
  // backfill or re-seal is never overwritten. v1 is never read again afterwards. Returns how many rows it moved.
  async migrateSecrets(lock: <T>(ref: string, fn: () => Promise<T>) => Promise<T>, opts: { migrateLegacy?: boolean } = {}): Promise<number> {
    const legacyRefs = (await this.list()).filter((r) => isLegacyBlob(r.secrets)).map((r) => r.ref);
    if (legacyRefs.length === 0) return 0;
    if (!opts.migrateLegacy) {
      throw new Error(
        `refusing to start: the registry holds ${legacyRefs.length} project secret blob(s) in the pre-v2 format (no project binding): ${legacyRefs.join(', ')}. ` +
          'If this is an upgrade from an older release, start the control plane once with MULTIBASE_MIGRATE_LEGACY_SECRETS=1 to re-seal them, then unset it. ' +
          'If it is not, the registry was tampered with.',
      );
    }
    this.allowLegacy = true;
    let moved = 0;
    try {
      for (const ref of legacyRefs) {
        await lock(ref, async () => {
          const row = await this.get(ref);
          if (!row || !isLegacyBlob(row.secrets)) return;
          const sealed = encryptSecrets(this.keys, this.activeKeyId, ref, this.secretsOf(row));
          const res = await this.db.registry.query('UPDATE projects SET secrets = $3 WHERE ref = $1 AND secrets = $2', [ref, row.secrets, sealed]);
          if ((res.rowCount ?? 0) > 0) moved++;
        });
      }
    } finally {
      this.allowLegacy = false;
    }
    // anything still v1 (a failed CAS) must not go unnoticed: it would be unreadable from now on
    for (const r of await this.list()) if (isLegacyBlob(r.secrets)) throw new Error(`secrets of ${r.ref} are still in the pre-v2 format after the migration`);
    return moved;
  }

  async remove(ref: string): Promise<void> {
    await this.db.registry.query('DELETE FROM projects WHERE ref = $1', [ref]);
  }

  secretsOf(row: ProjectRow): ProjectSecrets {
    return decryptSecrets(this.keys, row.ref, row.secrets, { allowLegacy: this.allowLegacy });
  }

  // Refuse to run when a row was sealed with a key this process does not hold (spec 5.3).
  async assertKeysKnown(): Promise<void> {
    const res = await this.db.registry.query<{ secrets: Buffer }>('SELECT secrets FROM projects');
    for (const r of res.rows) {
      const id = keyIdOf(r.secrets);
      if (!this.keys.has(id)) throw new Error(`registry holds secrets sealed with master key id ${id}, which is not configured; refusing to start`);
    }
  }
}

function one<T>(rows: T[]): T {
  const r = rows[0];
  if (r === undefined) throw new Error('expected one row');
  return r;
}
