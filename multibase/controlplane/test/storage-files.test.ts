import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StorageFiles } from '../src/storage-files.js';

// The layout of storage-api v1.96.0's file backend, measured: an object is local/<ref>/<bucket>/<name>/<version>, a resumable upload adds
// <version>.json (bucket, object name, content type) that stays after completion, and S3 multipart parts are under multiparts/<uploadId>/.
const ref = 'abcdefghij';
const other = 'jihgfedcba';
const v1 = '32eea6e6-e6a8-47e5-862a-e32f4016ca11';
const v2 = 'f460d2bd-0a0c-4c70-9a30-521fec186cfa';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function volume(files: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mb-storage-'));
  dirs.push(dir);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), 'x');
  }
  return { files: new StorageFiles(dir), has: (f: string) => existsSync(join(dir, f)) };
}

describe('StorageFiles.removeProject', () => {
  it('removes everything of the project, sidecars and multipart parts included, and nothing of another', async () => {
    const t = volume([
      `local/${ref}/docs/resumable.txt/${v1}.json`,
      `local/${ref}/docs/half.bin/${v2}`,
      `multiparts/up1/local/${ref}/docs/big.bin/${v1}/part-1`,
      `local/${other}/docs/a.txt/${v1}`,
      `multiparts/up2/local/${other}/docs/big.bin/${v1}/part-1`,
    ]);
    await t.files.removeProject(ref);
    expect(t.has(`local/${ref}`)).toBe(false);
    expect(t.has('multiparts/up1')).toBe(false);
    expect(t.has(`local/${other}/docs/a.txt/${v1}`)).toBe(true);
    expect(t.has(`multiparts/up2/local/${other}/docs/big.bin/${v1}/part-1`)).toBe(true);
  });

  it('is a no-op on an empty volume, and refuses a ref that is not one', async () => {
    const t = volume([`local/${other}/docs/a.txt/${v1}`]);
    await t.files.removeProject(ref);
    await expect(t.files.removeProject('..')).rejects.toThrow(/ref/);
    expect(t.has(`local/${other}/docs/a.txt/${v1}`)).toBe(true);
  });
});

describe('StorageFiles.removeStaleSidecars', () => {
  it('removes a sidecar whose object is gone, with the directories named after it', async () => {
    const t = volume([`local/${ref}/docs/folder/gone.txt/${v1}.json`, `local/${ref}/docs/kept.txt/${v2}`, `local/${ref}/docs/kept.txt/${v2}.json`]);
    expect(await t.files.removeStaleSidecars(ref)).toBe(1);
    expect(t.has(`local/${ref}/docs/folder`)).toBe(false);
    expect(t.has(`local/${ref}/docs/kept.txt/${v2}`)).toBe(true);
    expect(t.has(`local/${ref}/docs/kept.txt/${v2}.json`)).toBe(true);
  });

  // only <uuid>.json is a sidecar: an owner's object may itself be called something.json
  it('leaves an object whose own name ends in .json', async () => {
    const t = volume([`local/${ref}/docs/settings.json/${v1}`, `local/${ref}/docs/unversioned.json`]);
    expect(await t.files.removeStaleSidecars(ref)).toBe(0);
    expect(t.has(`local/${ref}/docs/settings.json/${v1}`)).toBe(true);
    expect(t.has(`local/${ref}/docs/unversioned.json`)).toBe(true);
  });

  it('a project with nothing stored is fine, and projects are listed from the volume', async () => {
    const t = volume([`local/${other}/docs/a.txt/${v1}`]);
    expect(await t.files.removeStaleSidecars(ref)).toBe(0);
    expect(await t.files.listProjects()).toEqual([other]);
    expect(await volume([]).files.listProjects()).toEqual([]);
  });
});
