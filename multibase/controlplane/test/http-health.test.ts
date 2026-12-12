import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HealthChecker, type Health } from '../src/health.js';
import { httpCall } from '../src/http.js';
import type { ProjectRow } from '../src/registry.js';

let server: Server;
let port: number;
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 'x');
      let sent = 0;
      const pump = (): void => {
        while (sent < 64 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
      return;
    }
    if (req.url === '/dribble') {
      // never idle for longer than the inactivity timeout, never finishes
      res.writeHead(200);
      const t = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    res.writeHead(200).end('small');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => void server.close());

describe('httpCall response cap', () => {
  it('returns a body under the cap', async () => {
    expect(await httpCall({ host: '127.0.0.1', port, path: '/small', maxBytes: 100 })).toEqual({ status: 200, body: 'small' });
  });

  it('aborts and fails a response over the cap (old code buffered all 64 MiB)', async () => {
    await expect(httpCall({ host: '127.0.0.1', port, path: '/big', maxBytes: 1024 * 1024 })).rejects.toThrow(/exceeds 1048576 bytes/);
  });

  it('applies a default cap when none is given', async () => {
    await expect(httpCall({ host: '127.0.0.1', port, path: '/big' })).rejects.toThrow(/exceeds 8388608 bytes/);
  });

  it('a status-only probe discards the body whatever its size', async () => {
    expect(await httpCall({ host: '127.0.0.1', port, path: '/big', discardBody: true })).toEqual({ status: 200, body: '' });
  });

  // B4: req.setTimeout is an inactivity timer; a peer that sends a byte every 20 ms never trips it
  it('a response that dribbles bytes past the limit is cut by the wall-clock deadline (buffered and discarded alike)', async () => {
    const t0 = Date.now();
    await expect(httpCall({ host: '127.0.0.1', port, path: '/dribble', timeoutMs: 300 })).rejects.toThrow(/deadline of 300 ms exceeded calling GET \/dribble/);
    await expect(httpCall({ host: '127.0.0.1', port, path: '/dribble', timeoutMs: 300, discardBody: true })).rejects.toThrow(/deadline of 300 ms exceeded/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('the deadline timer is cleared when the call settles (a finished call leaves nothing running)', async () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    try {
      expect(await httpCall({ host: '127.0.0.1', port, path: '/small', timeoutMs: 60_000 })).toEqual({ status: 200, body: 'small' });
      const deadline = set.mock.results.find((_r, i) => set.mock.calls[i]![1] === 60_000)!.value;
      expect(clear).toHaveBeenCalledWith(deadline);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });
});

describe('HealthChecker coalescing', () => {
  const row = { ref: 'abcdefghij', status: 'ACTIVE', storage: 'off', realtime: 'off', functions: 'off', pooler: 'off' } as unknown as ProjectRow;
  const health = (ref: string, ok = true): Health => ({ ref, ok, services: {} as Health['services'] });

  function make() {
    const hc = new HealthChecker({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    let clock = 0;
    hc.now = () => clock;
    const gates: Array<(h: Health) => void> = [];
    const run = vi.spyOn(hc as never as { run: () => Promise<Health> }, 'run').mockImplementation(() => new Promise<Health>((r) => gates.push(r)));
    return { hc, run, gates, advance: (ms: number) => (clock += ms) };
  }

  it('concurrent checks of one project share one probe run', async () => {
    const { hc, run, gates } = make();
    const calls = Array.from({ length: 50 }, () => hc.check(row, {} as never));
    expect(run).toHaveBeenCalledTimes(1);
    gates[0]!(health(row.ref));
    const all = await Promise.all(calls);
    expect(new Set(all).size).toBe(1);
  });

  it('reuses the result for 2 s after it finished, then probes again', async () => {
    const { hc, run, gates, advance } = make();
    const first = hc.check(row, {} as never);
    gates[0]!(health(row.ref));
    await first;
    advance(1999);
    await hc.check(row, {} as never);
    expect(run).toHaveBeenCalledTimes(1);
    advance(2);
    const again = hc.check(row, {} as never);
    expect(run).toHaveBeenCalledTimes(2);
    gates[1]!(health(row.ref));
    await again;
  });

  it('a status change is not answered from the old state, and another project is probed on its own', async () => {
    const { hc, run, gates } = make();
    const a = hc.check(row, {} as never);
    gates[0]!(health(row.ref));
    await a;
    void hc.check({ ...row, status: 'PAUSING' } as ProjectRow, {} as never);
    expect(run).toHaveBeenCalledTimes(2);
    void hc.check({ ...row, ref: 'zzzzzzzzzz' } as ProjectRow, {} as never);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('a failed run is not cached', async () => {
    const { hc, run } = make();
    run.mockRejectedValueOnce(new Error('boom'));
    await expect(hc.check(row, {} as never)).rejects.toThrow('boom');
    await Promise.resolve();
    void hc.check(row, {} as never);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
