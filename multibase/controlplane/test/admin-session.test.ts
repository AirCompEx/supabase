import { describe, expect, it, vi } from 'vitest';

const made: Record<string, unknown>[] = [];
vi.mock('pg', () => {
  class Client {
    constructor(config: Record<string, unknown>) {
      made.push(config);
    }
    on() {}
    async connect() {}
    async end() {}
  }
  class Pool {
    on() {}
    async end() {}
  }
  return { default: { Client, Pool } };
});

const { createDb } = await import('../src/db.js');

describe('superuser sessions on a database', () => {
  it('start with event triggers off (a login trigger fires at connect) and pg_catalog as the only search_path', async () => {
    const db = createDb({ dbHost: 'db', dbPort: 5432, superuserPassword: 'x', cpPassword: 'x' } as never);
    await db.asAdmin('app_abcdefghij', async () => undefined);
    expect(made).toEqual([expect.objectContaining({ user: 'supabase_admin', database: 'app_abcdefghij', options: '-c event_triggers=off -c search_path=pg_catalog' })]);
  });
});
