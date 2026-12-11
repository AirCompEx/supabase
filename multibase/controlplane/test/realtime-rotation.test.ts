import { describe, expect, it, vi } from 'vitest';
import { Provisioner } from '../src/provision.js';
import { RealtimeAdmin } from '../src/realtime.js';
import { newProjectSecrets } from '../src/crypto.js';

const secrets = newProjectSecrets();
const row = (ref: string, over: Record<string, unknown> = {}) => ({ ref, realtime: 'shared', status: 'ACTIVE', ...over });

function setup(rows: Record<string, unknown>[], enabled = true, replace?: (ref: string) => Promise<void>) {
  const replaceTenant = vi.fn(async (t: { ref: string }) => replace?.(t.ref));
  const p = new Provisioner({
    cfg: { realtimeEnabled: enabled },
    registry: { list: async () => rows, get: async (ref: string) => rows.find((r) => r.ref === ref), secretsOf: () => secrets },
    realtime: { available: async () => true, replaceTenant },
  } as never);
  return { p, replaceTenant };
}

describe('reregisterRealtimeTenants', () => {
  it('replaces the tenant of every ACTIVE/PAUSED shared-realtime project, from the registry secrets', async () => {
    const { p, replaceTenant } = setup([
      row('aaaaaaaaaa'),
      row('bbbbbbbbbb', { status: 'PAUSED' }),
      row('cccccccccc', { realtime: 'off' }),
      row('dddddddddd', { status: 'FAILED' }),
    ]);
    const out = await p.reregisterRealtimeTenants();
    expect(out).toEqual({ registered: ['aaaaaaaaaa', 'bbbbbbbbbb'], failed: [] });
    expect(replaceTenant.mock.calls[0]?.[0]).toMatchObject({ ref: 'aaaaaaaaaa', dbUser: 'rt_aaaaaaaaaa', dbPassword: secrets.passwords.rt, jwtSecret: secrets.jwt_secret });
  });

  it('reports a failing project and still handles the others; a second run gives the same result', async () => {
    const { p } = setup([row('aaaaaaaaaa'), row('bbbbbbbbbb')], true, async (ref) => {
      if (ref === 'aaaaaaaaaa') throw new Error('boom');
    });
    const first = await p.reregisterRealtimeTenants();
    expect(first.registered).toEqual(['bbbbbbbbbb']);
    expect(first.failed).toEqual([{ ref: 'aaaaaaaaaa', error: 'boom' }]);
    expect(await p.reregisterRealtimeTenants()).toEqual(first);
  });

  it('is refused when realtime is not enabled', async () => {
    await expect(setup([row('aaaaaaaaaa')], false).p.reregisterRealtimeTenants()).rejects.toThrow(/REALTIME_ENABLED=0/);
  });
});

describe('RealtimeAdmin.replaceTenant', () => {
  it('updates in place with PUT and never deletes (DELETE decrypts the old settings and fails under a new key)', async () => {
    const admin = new RealtimeAdmin('s', 'localhost');
    const call = vi.fn(async () => ({ status: 200, body: '' }));
    (admin as unknown as { call: unknown }).call = call;
    await admin.replaceTenant({ ref: 'aaaaaaaaaa', jwtSecret: 'j', dbName: 'd', dbUser: 'u', dbPassword: 'p' });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.slice(0, 2)).toEqual(['PUT', '/api/tenants/aaaaaaaaaa']);
  });
});
