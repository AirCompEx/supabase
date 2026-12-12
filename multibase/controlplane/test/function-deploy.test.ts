import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { ConflictError, NotFoundError, Provisioner } from '../src/provision.js';
import type { ProjectRow, Registry, Status } from '../src/registry.js';

const ref = 'abcdefghij';
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k', UI_DIR: '/nonexistent' });

function setup(status: Status, functions = 'dedicated') {
  const state = { row: { ref, status, functions } as unknown as ProjectRow | undefined };
  const registry = { get: async () => (state.row ? { ...state.row } : undefined) } as unknown as Registry;
  const put = vi.fn(async () => undefined);
  const p = new Provisioner({ cfg, registry, functionsStore: { put } } as never);
  return { state, p, put };
}

// a lifecycle sequence (what runDelete/runPause run under) that holds the project lock until released
async function holdLock(p: Provisioner, body: () => void) {
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const held = p.locked(ref, async () => {
    body();
    started();
    await new Promise<void>((r) => (release = r));
  });
  await running;
  return { release, held };
}

describe('function deploy vs project lifecycle (one lock)', () => {
  it('deploys on an ACTIVE project', async () => {
    const { p, put } = setup('ACTIVE');
    await p.deployFunction(ref, 'hello', 'src');
    expect(put).toHaveBeenCalledWith(ref, 'hello', 'src');
  });

  it('a PUT that passed the API status check while a delete took the lock does not write (old code: put() recreated the deleted dir)', async () => {
    const { p, put, state } = setup('ACTIVE');
    const del = await holdLock(p, () => (state.row!.status = 'DELETING')); // the delete sequence runs removeProject under this lock
    const deploy = p.deployFunction(ref, 'hello', 'src');
    let settled = false;
    void deploy.catch(() => undefined).finally(() => (settled = true));
    await Promise.resolve();
    expect(put).not.toHaveBeenCalled();
    expect(settled).toBe(false); // it waits for the lock, it does not race the teardown
    del.release();
    await del.held;
    await expect(deploy).rejects.toBeInstanceOf(ConflictError);
    expect(put).not.toHaveBeenCalled();
  });

  it('a project removed from the registry meanwhile is 404, not a write', async () => {
    const { p, put, state } = setup('ACTIVE');
    const del = await holdLock(p, () => (state.row = undefined));
    const deploy = p.deployFunction(ref, 'hello', 'src');
    del.release();
    await del.held;
    await expect(deploy).rejects.toBeInstanceOf(NotFoundError);
    expect(put).not.toHaveBeenCalled();
  });

  it('a pause that finished meanwhile refuses the deploy', async () => {
    const { p, put, state } = setup('ACTIVE');
    const pause = await holdLock(p, () => undefined);
    const deploy = p.deployFunction(ref, 'hello', 'src');
    state.row!.status = 'PAUSED';
    pause.release();
    await pause.held;
    await expect(deploy).rejects.toBeInstanceOf(ConflictError);
    expect(put).not.toHaveBeenCalled();
  });

  it('refuses a project created without functions', async () => {
    const { p, put } = setup('ACTIVE', 'off');
    await expect(p.deployFunction(ref, 'hello', 'src')).rejects.toBeInstanceOf(ConflictError);
    expect(put).not.toHaveBeenCalled();
  });
});
