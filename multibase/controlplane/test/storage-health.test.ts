import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRow } from '../src/registry.js';

let answer: (o: { port?: number; path: string }) => { status: number; body: string };
vi.mock('../src/http.js', async (orig) => ({
  ...(await orig<typeof import('../src/http.js')>()),
  httpCall: vi.fn(async (o: { port?: number; path: string }) => answer(o)),
}));

const { StorageAdmin } = await import('../src/storage.js');
const { HealthChecker } = await import('../src/health.js');

beforeEach(() => {
  answer = () => ({ status: 200, body: '' });
});

describe('StorageAdmin.available: the data service /status', () => {
  const asks = async (status: number) => {
    answer = () => ({ status, body: '' });
    return new StorageAdmin('k', 'localhost').available();
  };
  it('is true for any 2xx and false for 5xx / 4xx / a failed call', async () => {
    expect(await asks(200)).toBe(true);
    expect(await asks(204)).toBe(true);
    expect(await asks(500)).toBe(false);
    expect(await asks(404)).toBe(false);
    answer = () => { throw new Error('ECONNREFUSED'); };
    expect(await new StorageAdmin('k', 'localhost').available()).toBe(false);
  });
});

describe('HealthChecker storage probe', () => {
  const row = { ref: 'abcdefghij', status: 'ACTIVE', storage: 'shared', realtime: 'off', functions: 'off', pooler: 'off' } as unknown as ProjectRow;
  const checker = (storage: { hasTenant: () => Promise<boolean>; available: () => Promise<boolean> }) =>
    new HealthChecker(
      {} as never,
      { withClient: async () => 'select 1 ok' } as never,
      { isRunning: async () => true, execExitCode: async () => 0 } as never,
      storage as never,
      {} as never,
      {} as never,
    );

  it('is healthy only when the tenant is registered AND the data service answers', async () => {
    const ok = await checker({ hasTenant: async () => true, available: async () => true }).check(row, {} as never);
    expect(ok.services.storage).toMatchObject({ enabled: true, ok: true });
  });

  it('fails when the tenant is registered but the data service is down (old code: "tenant registered", ok)', async () => {
    const h = await checker({ hasTenant: async () => true, available: async () => false }).check(row, {} as never);
    expect(h.services.storage.ok).toBe(false);
    expect(h.services.storage.detail).toMatch(/data service/);
  });

  it('fails when the tenant is not registered', async () => {
    const h = await checker({ hasTenant: async () => false, available: async () => true }).check(row, {} as never);
    expect(h.services.storage).toMatchObject({ ok: false, detail: 'tenant not registered' });
  });
});
