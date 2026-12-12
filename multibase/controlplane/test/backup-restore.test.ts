import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The real scripts, run as processes against a scripted docker daemon (fixtures/fake-docker.mjs).
// SCRIPTS_UNDER_TEST points the same checks at another copy of scripts/ (how they were shown to fail on the previous version).
const SCRIPTS = process.env.SCRIPTS_UNDER_TEST ?? fileURLToPath(new URL('../../scripts', import.meta.url));
const FAKE = new URL('./fixtures/fake-docker.mjs', import.meta.url).href;
const VOLUMES = ['db-data', 'db-config', 'storage-data', 'functions-data', 'studio-snippets'];
const volumeNames = VOLUMES.map((v) => `multibase_${v}`);
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mb-backup-'));
  cpSync(SCRIPTS, join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, '.env'), 'MULTIBASE_MASTER_KEY=not-a-key\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(script: string, args: string[], scenario: object) {
  const files = { FAKE_SCENARIO: join(root, 'scenario.json'), FAKE_LOG: join(root, 'log.json') };
  writeFileSync(files.FAKE_SCENARIO, JSON.stringify(scenario));
  const r = spawnSync(process.execPath, ['--import', FAKE, join(root, 'scripts', script), ...args], { encoding: 'utf8', env: { ...process.env, ...files }, timeout: 60_000 });
  const log = JSON.parse(readFileSync(files.FAKE_LOG, 'utf8')) as { calls: string[]; tars: { volume: string; running: string[] }[]; containers: { name: string; running: boolean }[] };
  return { code: r.status, out: `${r.stdout}${r.stderr}`, ...log };
}

const compose = (service: string, mounts: string[] = []) => ({ id: `id-${service}`, name: `multibase-${service}-1`, service, running: true, mounts, labels: { 'com.docker.compose.project': 'multibase', 'com.docker.compose.service': service } });
const project = (kind: string, ref: string) => ({ id: `id-${kind}-${ref}`, name: `${kind}-${ref}`, running: true, mounts: [], labels: { 'multibase.project': ref, 'multibase.install': 'multibase' } });
const stack = () => [
  compose('db', ['multibase_db-data', 'multibase_db-config']),
  compose('controlplane', ['multibase_functions-data', 'multibase_storage-data']),
  compose('storage', ['multibase_storage-data']),
  compose('caddy'),
  project('auth', 'aaaaaaaaaa'),
];

describe('backup.mjs stops every writer before it archives', () => {
  it('a project container the control plane creates while it is being stopped is stopped too', () => {
    const r = run('backup.mjs', [join(root, 'out')], { containers: stack(), volumes: volumeNames, createsWhileStopping: project('rest', 'bbbbbbbbbb') });
    expect(r.code, r.out).toBe(0);
    expect(r.tars).toHaveLength(VOLUMES.length);
    for (const t of r.tars) expect(t.running, `still running while ${t.volume} was archived`).toEqual([]);
    // and it is started again afterwards with the rest
    expect(r.containers.filter((c) => !c.running)).toEqual([]);
  });

  it('a container still writing to a volume (not part of the installation) stops the backup: nothing is archived, the stack comes back', () => {
    const intruder = { id: 'id-x', name: 'someone-elses-tool', running: true, mounts: ['multibase_storage-data'], labels: {} };
    const r = run('backup.mjs', [join(root, 'out')], { containers: [...stack(), intruder], volumes: volumeNames });
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain('someone-elses-tool');
    expect(r.tars).toEqual([]);
    expect(existsSync(join(root, 'out', 'manifest.json'))).toBe(false);
    expect(r.containers.filter((c) => !c.running)).toEqual([]);
  });
});

describe('backup.mjs tells the truth about the restart', () => {
  it('Postgres that never becomes healthy: exit nonzero, no "started again"', () => {
    const r = run('backup.mjs', [join(root, 'out')], { containers: stack(), volumes: volumeNames, health: 'starting' });
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).not.toContain('stack started again');
    expect(r.out).toContain('NOT FULLY RUNNING');
  });
});

describe('backup.mjs records what the drill compares against', () => {
  it('the manifest carries the file hashes of the function and object volumes', () => {
    const r = run('backup.mjs', [join(root, 'out')], { containers: stack(), volumes: volumeNames });
    expect(r.code, r.out).toBe(0);
    const manifest = JSON.parse(readFileSync(join(root, 'out', 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.inventory).sort()).toEqual(['functions-data', 'storage-data']);
  });
});

describe('restore.mjs verifies .env before it creates or writes any volume', () => {
  function backup(envSum: string | undefined): string {
    const dir = join(root, 'b');
    mkdirSync(dir);
    const files: Record<string, string> = {};
    for (const v of VOLUMES) {
      writeFileSync(join(dir, `${v}.tar`), v);
      files[`${v}.tar`] = sha(v);
    }
    writeFileSync(join(dir, '.env'), 'MULTIBASE_MASTER_KEY=swapped\n');
    if (envSum !== undefined) files['.env'] = envSum;
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ files }));
    return dir;
  }

  for (const [what, sum] of [['no .env entry', undefined], ['an empty .env entry', ''], ['a .env that does not match', sha('the original')]] as const) {
    it(`${what}: refused, and no volume is created or written`, () => {
      const r = run('restore.mjs', [backup(sum), '--project', 'copy'], {});
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain('.env');
      expect(r.calls.filter((c) => c.startsWith('volume create') || c.startsWith('run '))).toEqual([]);
    });
  }

  it('a matching entry restores', () => {
    const r = run('restore.mjs', [backup(sha('MULTIBASE_MASTER_KEY=swapped\n')), '--project', 'copy'], {});
    expect(r.code, r.out).toBe(0);
    expect(r.calls.filter((c) => c.startsWith('volume create'))).toHaveLength(VOLUMES.length);
  });
});

describe('the volume inventory the drill compares', () => {
  it('finds a missing directory, an added file and a same-length replacement', async () => {
    // @ts-expect-error plain .mjs script, no declarations
    const { INVENTORY_SCRIPT, inventoryDiff } = await import('../../scripts/volumes.mjs');
    const dir = join(root, 'vol');
    const scan = () => JSON.parse(spawnSync(process.execPath, ['-e', INVENTORY_SCRIPT, dir], { encoding: 'utf8' }).stdout);
    mkdirSync(join(dir, 'ref', 'hello'), { recursive: true });
    mkdirSync(join(dir, 'ref', 'empty'));
    writeFileSync(join(dir, 'ref', 'hello', 'index.ts'), 'aaaa');
    const recorded = scan();
    expect(inventoryDiff(recorded, scan())).toEqual([]);
    writeFileSync(join(dir, 'ref', 'hello', 'index.ts'), 'bbbb');
    rmSync(join(dir, 'ref', 'empty'), { recursive: true });
    writeFileSync(join(dir, 'ref', 'extra'), 'x');
    expect(inventoryDiff(recorded, scan()).sort()).toEqual(['changed: ref/hello/index.ts', 'missing: ref/empty/', 'not in the backup: ref/extra']);
  });
});
