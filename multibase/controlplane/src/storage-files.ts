import { access, readdir, rm, rmdir } from 'node:fs/promises';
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

// The storage volume, for what the Storage API leaves behind (storage-api v1.96.0, file backend): a resumable upload writes
// <version>.json (bucket, object name, content type) next to the object and never removes it, not on completion and not when the object
// is deleted; unfinished resumable and S3 multipart uploads keep their parts, which emptying a bucket does not touch.
export class StorageFiles {
  constructor(private readonly dir: string) {}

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

  async listProjects(): Promise<string[]> {
    return (await entries(join(this.dir, BUCKET_DIR))).map((e) => e.name).filter((n) => REF_RE.test(n));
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
