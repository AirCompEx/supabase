import { describe, expect, it, vi } from 'vitest';

// The real startup caller (src/index.ts) on stubbed collaborators: the startup reconcile never finishes here, so everything the
// process does after starting it proves that main() does not await it.
const seen: string[] = [];

vi.mock('../src/config.js', () => ({ loadConfig: () => ({ port: 0, stuckMinutes: 2, masterKeyId: 1, masterKey: Buffer.alloc(32), installId: 'test' }) }));
vi.mock('../src/db.js', () => ({ createDb: () => ({ close: async () => undefined }) }));
vi.mock('../src/bootstrap.js', () => ({ bootstrapDatabase: async () => void seen.push('bootstrap') }));
vi.mock('../src/server.js', () => ({ buildServer: async () => ({ listen: async () => void seen.push('listen'), close: async () => undefined }) }));
vi.mock('../src/caddy.js', () => ({ CaddyAdmin: class { ready = async () => true; } }));
vi.mock('../src/docker.js', () => ({ Docker: class {} }));
vi.mock('../src/functions.js', () => ({ FunctionsStore: class {} }));
vi.mock('../src/health.js', () => ({ HealthChecker: class {} }));
vi.mock('../src/pooler.js', () => ({ PoolerAdmin: class {} }));
vi.mock('../src/realtime.js', () => ({ RealtimeAdmin: class {} }));
vi.mock('../src/storage.js', () => ({ StorageAdmin: class {} }));
vi.mock('../src/storage-files.js', () => ({ StorageFiles: class {}, SWEEP_INTERVAL_MS: 1 }));
vi.mock('../src/registry.js', () => ({
  Registry: class {
    assertKeysKnown = async () => undefined;
    migrateSecrets = async () => 0;
    list = async () => [];
  },
}));
vi.mock('../src/provision.js', () => ({
  Provisioner: class {
    recoverRealtimeTemplate = async () => void seen.push('template cleanup');
  },
}));
vi.mock('../src/erasure.js', () => ({ runAuditPurge: async () => void seen.push('timers') }));
vi.mock('../src/reconcile.js', () => ({
  reconcile: () => new Promise<void>(() => seen.push('reconcile')),
  reconcileUntilDone: async (run: () => Promise<void>) => {
    await run();
    return 1;
  },
  recoverStuck: async () => [],
  repairRoutes: async () => undefined,
}));

describe('control plane startup', () => {
  it('cleans the template before serving, and keeps going while the startup reconcile is still running', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as never);
    await import('../src/index.js');
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['bootstrap', 'template cleanup', 'listen', 'reconcile', 'timers']);
    vi.restoreAllMocks();
  });
});
