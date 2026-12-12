import { access, readdir, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { REF_RE } from './sql.js';

// GLOBAL_S3_BUCKET of the storage service (compose.yaml): the top directory of its file backend
const BUCKET_DIR = 'local';
const SIDECAR_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';
const entries = (dir: string) =>
  readdir(dir, { withFileTypes: true }).catch((e: unknown) => {
    if (isMissing(e)) return [];
    throw e;
  });

// how often index.ts sweeps expired uploads; part of the "removed by" time erasure reports
export const SWEEP_INTERVAL_MS = 3_600_000;
// after its expiry an upload is removed only once its data has been quiet this long: a PATCH started just before expiry still writes
const UPLOAD_GRACE_MS = 15 * 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface UnfinishedLeft {
  removed: number;
  // unfinished uploads still resumable (or still being written): nothing records whose they are
  pending: number;
  goneBy?: Date;
}

// The storage volume, for what the Storage API leaves behind (storage-api v1.96.0, file backend): a resumable upload writes
// <version>.json (bucket, object name, content type) next to the object and never removes it, not on completion and not when the object
// is deleted; unfinished resumable and S3 multipart uploads keep their parts, which emptying a bucket does not touch.
export class StorageFiles {
  // tusExpiryMs: TUS_URL_EXPIRY_MS of the storage service; an upload older than that can no longer be resumed by anyone
  constructor(
    private readonly dir: string,
    private readonly tusExpiryMs = 3_600_000,
  ) {}

  private projectDir(ref: string): string {
    if (!REF_RE.test(ref)) throw new Error('bad project ref');
    return join(this.dir, BUCKET_DIR, ref);
  }

  async removeProject(ref: string): Promise<void> {
    await rm(this.projectDir(ref), { recursive: true, force: true });
    const multiparts = join(this.dir, 'multiparts');
    for (const upload of await entries(multiparts)) {
      await rm(join(multiparts, upload.name, BUCKET_DIR, ref), { recursive: true, force: true });
      await removeIfEmpty(join(multiparts, upload.name, BUCKET_DIR));
      await removeIfEmpty(join(multiparts, upload.name));
    }
  }

  // Removes sidecars whose object no longer exists, and the directories that carried its name. Returns how many. An upload in progress
  // is left alone: its data file is created before its sidecar.
  async removeStaleSidecars(ref: string): Promise<number> {
    const root = this.projectDir(ref);
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await entries(dir)) {
        const path = join(dir, e.name);
        if (e.isDirectory()) {
          await walk(path);
          continue;
        }
        const version = SIDECAR_RE.exec(e.name)?.[1];
        if (version === undefined || (await exists(join(dir, version)))) continue;
        await rm(path, { force: true });
        removed++;
        for (let d = dirname(path); d !== root && (await removeIfEmpty(d)); d = dirname(d));
      }
    };
    await walk(root);
    return removed;
  }

  // The parts of S3 multipart uploads whose database records were removed.
  async removeMultipartUploads(ref: string, uploadIds: Iterable<string>): Promise<void> {
    if (!REF_RE.test(ref)) throw new Error('bad project ref');
    const multiparts = join(this.dir, 'multiparts');
    for (const id of uploadIds) {
      if (!UUID_RE.test(id)) throw new Error('bad multipart upload id');
      await rm(join(multiparts, id, BUCKET_DIR, ref), { recursive: true, force: true });
      await removeIfEmpty(join(multiparts, id, BUCKET_DIR));
      await removeIfEmpty(join(multiparts, id));
    }
  }

  // Unfinished resumable uploads (the data is shorter than the size the sidecar declares, as storage-api's own store defines it).
  // storage-api v1.96.0 refuses to resume one after TUS_URL_EXPIRY_MS but never deletes it, so the expired ones are removed here.
  async removeExpiredUploads(ref: string, now = Date.now()): Promise<UnfinishedLeft> {
    const root = this.projectDir(ref);
    const left: UnfinishedLeft = { removed: 0, pending: 0 };
    let latest = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await entries(dir)) {
        const path = join(dir, e.name);
        if (e.isDirectory()) {
          await walk(path);
          continue;
        }
        const version = SIDECAR_RE.exec(e.name)?.[1];
        if (version === undefined) continue;
        const data = join(dir, version);
        const file = await stat(data).catch((err: unknown) => {
          if (isMissing(err)) return undefined; // no data: removeStaleSidecars takes it
          throw err;
        });
        if (!file) continue;
        const sidecar = await readSidecar(path);
        if (!sidecar || sidecar.size === file.size) continue;
        const expires = (Number.isNaN(sidecar.created) ? file.mtimeMs : sidecar.created) + this.tusExpiryMs + UPLOAD_GRACE_MS;
        if (now < expires || now - file.mtimeMs < UPLOAD_GRACE_MS) {
          left.pending++;
          latest = Math.max(latest, expires, now);
          continue;
        }
        await rm(data, { force: true });
        await rm(path, { force: true });
        left.removed++;
        for (let d = dirname(path); d !== root && (await removeIfEmpty(d)); d = dirname(d));
      }
    };
    await walk(root);
    if (left.pending > 0) left.goneBy = new Date(latest + SWEEP_INTERVAL_MS);
    return left;
  }

  async listProjects(): Promise<string[]> {
    return (await entries(join(this.dir, BUCKET_DIR))).map((e) => e.name).filter((n) => REF_RE.test(n));
  }
}

// undefined: not a sidecar we can read (being written, or a file of another shape), so it is left alone
async function readSidecar(path: string): Promise<{ size: number | undefined; created: number } | undefined> {
  try {
    const s = JSON.parse(await readFile(path, 'utf8')) as { id?: unknown; size?: unknown; creation_date?: unknown };
    if (typeof s.id !== 'string') return undefined;
    return { size: typeof s.size === 'number' ? s.size : undefined, created: Date.parse(String(s.creation_date)) };
  } catch (e) {
    if (isMissing(e) || e instanceof SyntaxError) return undefined;
    throw e;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

async function removeIfEmpty(dir: string): Promise<boolean> {
  try {
    await rmdir(dir);
    return true;
  } catch (e) {
    if (isMissing(e) || (e as NodeJS.ErrnoException).code === 'ENOTEMPTY') return false;
    throw e;
  }
}
