import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REF_RE } from './sql.js';

export const FUNCTION_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
export const MAX_FUNCTION_BYTES = 512 * 1024;

export interface FunctionInfo {
  name: string;
  bytes: number;
  updated_at: string;
}

// Edge Functions source, one directory per project on the functions volume: <dir>/<ref>/main (the router, written by the
// control plane) and <dir>/<ref>/<name>/index.ts (the owner's functions). The project's container mounts only its own
// <ref> sub-directory, read-only. The control plane is the only writer.
export class FunctionsStore {
  constructor(
    private readonly dir: string,
    private readonly mainSource: URL,
  ) {}

  private projectDir(ref: string): string {
    if (!REF_RE.test(ref)) throw new Error('bad project ref');
    return join(this.dir, ref);
  }

  private fnDir(ref: string, name: string): string {
    if (!FUNCTION_NAME_RE.test(name) || name === 'main') throw new Error('bad function name');
    return join(this.projectDir(ref), name);
  }

  // The router is rewritten on every start so an upgraded control plane ships its newer router to existing projects.
  // Returns true when the router on disk was missing or differed, i.e. a running container still holds the old one in memory.
  async init(ref: string): Promise<boolean> {
    const target = join(this.projectDir(ref), 'main', 'index.ts');
    await mkdir(join(this.projectDir(ref), 'main'), { recursive: true });
    const source = await readFile(this.mainSource, 'utf8');
    const had = await readFile(target, 'utf8').catch(() => undefined);
    if (had === source) return false;
    await this.serial(target, () => this.atomicWrite(target, source));
    return had !== undefined;
  }

  // sha256 of the router source init() puts on the volume: what a container started now will load
  async routerHash(): Promise<string> {
    return createHash('sha256').update(await readFile(this.mainSource)).digest('hex');
  }

  // Writers of one path (a function, or a router) run one after another, in call order; other paths are independent.
  private readonly chains = new Map<string, Promise<unknown>>();
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }

  // a unique temp name in the target's own directory (same filesystem, so rename is atomic), removed again if the write or rename fails
  private async atomicWrite(path: string, content: string): Promise<void> {
    const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, content, { mode: 0o644 });
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async put(ref: string, name: string, source: string): Promise<void> {
    if (Buffer.byteLength(source) > MAX_FUNCTION_BYTES) throw new Error(`function source over ${MAX_FUNCTION_BYTES} bytes`);
    const dir = this.fnDir(ref, name);
    await this.serial(dir, async () => {
      await mkdir(dir, { recursive: true });
      await this.atomicWrite(join(dir, 'index.ts'), source);
    });
  }

  async list(ref: string): Promise<FunctionInfo[]> {
    const out: FunctionInfo[] = [];
    let entries: string[];
    try {
      entries = await readdir(this.projectDir(ref));
    } catch {
      return out;
    }
    for (const name of entries.sort()) {
      if (name === 'main' || !FUNCTION_NAME_RE.test(name)) continue;
      try {
        const s = await stat(join(this.projectDir(ref), name, 'index.ts'));
        out.push({ name, bytes: s.size, updated_at: s.mtime.toISOString() });
      } catch {
        // a directory without index.ts is not a deployed function
      }
    }
    return out;
  }

  remove(ref: string, name: string): Promise<boolean> {
    const dir = this.fnDir(ref, name);
    return this.serial(dir, async () => {
      try {
        await stat(dir);
      } catch {
        return false;
      }
      await rm(dir, { recursive: true, force: true });
      return true;
    });
  }

  async removeProject(ref: string): Promise<void> {
    await rm(this.projectDir(ref), { recursive: true, force: true });
  }

  async listProjects(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((n) => REF_RE.test(n));
    } catch {
      return [];
    }
  }
}
