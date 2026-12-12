import type { CaddyAdmin } from './caddy.js';
import { activeRoute, pausedRoute } from './caddy.js';
import type { Config } from './config.js';
import { newProjectSecrets, randomHex, randomRef, type ProjectSecrets } from './crypto.js';
import type { Db } from './db.js';
import type { Docker } from './docker.js';
import { authName, containersFor, functionsName, INSTALL_LABEL, projectHost, restName, SPEC_LABEL, specStamp } from './containers.js';
import { removeMultipartRecords } from './erasure.js';
import type { HealthChecker } from './health.js';
import { sleep } from './http.js';
import type { ProjectRow, Registry, Status } from './registry.js';
import { allRoleNames, connectStatements, createRoleStatements, dashReadStatements, dbName, projectRoles, STUDIO_SCHEMAS } from './roles.js';
import { ident, lit } from './sql.js';
import type { FunctionsStore } from './functions.js';
import type { PoolerAdmin } from './pooler.js';
import type { RealtimeAdmin } from './realtime.js';
import type { StorageAdmin } from './storage.js';
import type { StorageFiles } from './storage-files.js';

export interface CreateInput {
  name: string;
  realtime: boolean;
  storage: boolean;
  functions: boolean;
}

export class ValidationError extends Error {}
export class ConflictError extends Error {}
export class NotFoundError extends Error {}
// Supavisor still holds the project's tenant: the pause is not complete and must not be reported as PAUSED (nor rolled back)
export class PoolerRemovalPending extends Error {}

// the template migration's throwaway Realtime tenant (4 letters: never a project ref)
const TEMPLATE_TENANT = 'tmpl';

export interface Deps {
  cfg: Config;
  db: Db;
  registry: Registry;
  docker: Docker;
  caddy: CaddyAdmin;
  storage: StorageAdmin;
  storageFiles: StorageFiles;
  realtime: RealtimeAdmin;
  pooler: PoolerAdmin;
  functionsStore: FunctionsStore;
  health: HealthChecker;
  // compose project of this installation, written on every project container it creates (INSTALL_LABEL); undefined when unknown
  installId?: string;
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  // true while a task holds the lock or waits for it
  get busy(): boolean {
    return this.pending > 0;
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    const done = (): void => {
      this.pending--;
    };
    next.then(done, done);
    return next;
  }
}

const log = (msg: string): void => console.log(`[provision] ${msg}`);

export class Provisioner {
  private readonly perProject = new Map<string, Mutex>();
  private readonly transitions = new Map<string, Mutex>();
  private readonly deleting = new Set<string>();
  // CREATE DATABASE ... TEMPLATE fails while the template has another session, so creations are serialised
  private readonly templateLock = new Mutex();

  constructor(readonly deps: Deps) {}

  locked<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    let m = this.perProject.get(ref);
    if (!m) {
      m = new Mutex();
      this.perProject.set(ref, m);
    }
    return m.run(fn);
  }

  // Like `locked`, but never waits: when the project's lock is held (or queued) the task is not run and { ran: false } comes back.
  // The busy check and the enqueue happen in the same tick, so nothing can take the lock in between.
  async tryLocked<T>(ref: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.perProject.get(ref)?.busy) return { ran: false };
    return { ran: true, value: await this.locked(ref, fn) };
  }

  // ---- lifecycle entry points: set the transitional status synchronously, finish in the background ----

  async create(input: CreateInput): Promise<ProjectRow> {
    if (input.realtime && !this.deps.cfg.realtimeEnabled) throw new ValidationError('realtime is not running in this stack (REALTIME_ENABLED=0)');
    const row = await this.deps.registry.insert({
      ref: randomRef(),
      name: input.name,
      realtime: input.realtime ? 'shared' : 'off',
      storage: input.storage ? 'shared' : 'off',
      functions: input.functions ? 'dedicated' : 'off',
      pooler: this.deps.pooler.enabled ? 'shared' : 'off',
      secrets: newProjectSecrets(),
    });
    this.background(row.ref, 'create', () => this.runCreate(row.ref));
    return row;
  }

  // Check-and-set of the status under the project's transition lock, so two concurrent calls cannot both pass the check.
  // This is a second, short lock per project, not the long `locked` one: a create/resume holds that for minutes, and a pause or
  // delete arriving then must answer 409 (or flip the status) at once instead of hanging until the create ends.
  private transition<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    let m = this.transitions.get(ref);
    if (!m) {
      m = new Mutex();
      this.transitions.set(ref, m);
    }
    return m.run(fn);
  }

  private async moveFrom(ref: string, from: Status, to: Status, verb: string): Promise<void> {
    await this.transition(ref, async () => {
      const row = await this.require(ref);
      if (row.status !== from) throw new ConflictError(`cannot ${verb} a project in status ${row.status}`);
      await this.deps.registry.setStatus(ref, to);
    });
  }

  async pause(ref: string): Promise<ProjectRow> {
    await this.moveFrom(ref, 'ACTIVE', 'PAUSING', 'pause');
    this.background(ref, 'pause', () => this.runPause(ref));
    return this.require(ref);
  }

  async resume(ref: string): Promise<ProjectRow> {
    await this.moveFrom(ref, 'PAUSED', 'RESUMING', 'resume');
    this.background(ref, 'resume', () => this.runResume(ref));
    return this.require(ref);
  }

  async delete(ref: string): Promise<ProjectRow> {
    const queue = await this.transition(ref, async () => {
      const row = await this.require(ref);
      if (row.status !== 'DELETING') await this.deps.registry.setStatus(ref, 'DELETING');
      // one delete sequence at a time per project; a project stuck in DELETING (a failed purge) is retried by the next call
      if (this.deleting.has(ref)) return false;
      this.deleting.add(ref);
      return true;
    });
    if (queue) this.background(ref, 'delete', () => this.runDelete(ref).finally(() => this.deleting.delete(ref)));
    return this.require(ref);
  }

  async require(ref: string): Promise<ProjectRow> {
    const row = await this.deps.registry.get(ref);
    if (!row) throw new NotFoundError(`project ${ref} not found`);
    return row;
  }

  // Deploys a function under the same lock as delete/pause/resume (teardown, which removes the project's source directory, runs under
  // it too), so the status check and the write are one step: a DELETE accepted meanwhile cannot have its source dir recreated by a
  // PUT that already passed the check, and the PUT cannot answer success for a project that is going away.
  deployFunction(ref: string, name: string, source: string): Promise<void> {
    return this.locked(ref, async () => {
      const row = await this.require(ref);
      if (row.functions === 'off') throw new ConflictError('this project was created without Edge Functions');
      if (row.status !== 'ACTIVE') throw new ConflictError(`project is ${row.status}; deploy needs an ACTIVE project`);
      await this.deps.functionsStore.put(ref, name, source);
    });
  }

  background(ref: string, what: string, fn: () => Promise<void>): void {
    void this.locked(ref, fn).catch((err: unknown) => console.error(`[provision] ${what} ${ref} failed: ${err instanceof Error ? err.stack : String(err)}`));
  }

  // ---- sequences ----

  async runCreate(ref: string): Promise<void> {
    const row = await this.require(ref);
    const secrets = this.deps.registry.secretsOf(row);
    try {
      await this.ensureRuntime(row, secrets);
      await this.waitHealthy(row, secrets, 120_000);
      // compare-and-set: a DELETE accepted while this ran (DELETING) must survive; its queued teardown runs next under the project lock
      if (await this.deps.registry.setStatusIf(ref, 'CREATING', 'ACTIVE')) log(`${ref} ACTIVE`);
      else log(`${ref} create finished but the project is no longer CREATING (delete requested); leaving the status`);
    } catch (err) {
      console.error(`[provision] create ${ref} failed: ${err instanceof Error ? err.message : String(err)}`);
      // A DELETE accepted while the create ran (status DELETING) owns the teardown: its queued runDelete runs next under this lock.
      const current = await this.deps.registry.get(ref);
      if (current && current.status !== 'CREATING') {
        log(`${ref} create failed but the project is ${current.status} (delete requested); skipping the rollback, the queued delete tears it down`);
        return;
      }
      console.error(`[provision] rolling back create ${ref}`);
      // the route and Storage tenant are live from ensureRuntime on, so an upload may already have happened: purge, best effort
      await this.teardown(row, secrets, { purgeObjects: true, bestEffort: true }).catch((e: unknown) => console.error(`[provision] rollback of ${ref} incomplete: ${String(e)}`));
      await this.deps.registry.setStatusIf(ref, 'CREATING', 'FAILED');
    }
  }

  // Waits between the attempts of a completion write (4 attempts in all); a field so a test can zero them.
  completionRetryMs: number[] = [250, 1000, 3000];

  // A transient registry error on a completion write must not strand the row in PAUSING/RESUMING: retry a few times with backoff.
  // Still failing: the error surfaces, the row keeps its transitional status, and recoverStuck (reconcile.ts) re-runs the sequence.
  private async retried<T>(what: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const wait = this.completionRetryMs[attempt];
        if (wait === undefined) throw e;
        console.error(`[provision] ${what} failed (${e instanceof Error ? e.message : String(e)}); retrying in ${wait} ms`);
        await sleep(wait);
      }
    }
  }

  // A failed pause/resume must not strand the row in a transitional status (the API refuses every lifecycle call in those). It goes
  // back to the status it came from, after an undo of the partial work so the runtime matches the status again. If the undo itself
  // fails the runtime is in an unknown state, so no stable status is claimed: the row keeps its transitional status and recoverStuck
  // runs the sequence again (every step is idempotent). The error is rethrown by the caller for the log.
  private async settleBack(ref: string, from: Status, to: Status, undo: (row: ProjectRow) => Promise<void>): Promise<void> {
    try {
      const row = await this.deps.registry.get(ref);
      if (row && row.status === from) await undo(row);
    } catch (e) {
      console.error(`[provision] undoing the partial ${from} of ${ref} failed, keeping ${from}: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    await this.retried(`settling ${ref} back to ${to}`, () => this.deps.registry.setStatusIf(ref, from, to));
  }

  async runPause(ref: string): Promise<void> {
    const row = await this.require(ref);
    try {
      await this.stopRuntime(row);
    } catch (err) {
      // route and containers are already down; going back to ACTIVE would reopen them. The row stays PAUSING and recoverStuck retries.
      if (!(err instanceof PoolerRemovalPending)) await this.settleBack(ref, 'PAUSING', 'ACTIVE', (r) => this.ensureRuntime(r, this.deps.registry.secretsOf(r)));
      throw err;
    }
    await this.retried(`completing pause of ${ref}`, () => this.deps.registry.setStatusIf(ref, 'PAUSING', 'PAUSED'));
  }

  async runResume(ref: string): Promise<void> {
    const row = await this.require(ref);
    const secrets = this.deps.registry.secretsOf(row);
    try {
      await this.ensureRuntime(row, secrets);
      await this.waitHealthy(row, secrets, 120_000);
    } catch (err) {
      await this.settleBack(ref, 'RESUMING', 'PAUSED', (r) => this.stopRuntime(r));
      throw err;
    }
    await this.retried(`completing resume of ${ref}`, () => this.deps.registry.setStatusIf(ref, 'RESUMING', 'ACTIVE'));
  }

  async runDelete(ref: string): Promise<void> {
    const row = await this.deps.registry.get(ref);
    if (!row) return;
    const secrets = this.deps.registry.secretsOf(row);
    await this.teardown(row, secrets, { purgeObjects: true });
    await this.deps.registry.remove(ref);
    log(`${ref} deleted`);
  }

  // ---- idempotent steps ----

  // Spec 5.3 steps 2-5, safe to call again for a project that is partly or fully built.
  // waitForServices false (startup): a shared service that is down is not waited for and does not stop the other steps; the call
  // fails at the end and the startup retry completes it, so one missing service never delays the other projects.
  async ensureRuntime(row: ProjectRow, secrets: ProjectSecrets, opts: { waitForServices?: boolean } = {}): Promise<void> {
    const wait = opts.waitForServices ?? true;
    await this.ensureDatabase(row, secrets);
    await this.ensureContainers(row, secrets);
    const missing: string[] = [];
    const shared = async (what: string, step: () => Promise<void>): Promise<void> => {
      if (wait) return step();
      await step().catch((e: unknown) => void missing.push(`${what}: ${e instanceof Error ? e.message : String(e)}`));
    };
    if (row.storage !== 'off') await shared('storage', () => this.ensureStorageTenant(row, secrets, wait));
    if (row.realtime !== 'off') await shared('realtime', () => this.ensureRealtimeTenant(row, secrets));
    if (row.pooler !== 'off') await shared('pooler', () => this.ensurePoolerTenant(row, wait));
    await this.deps.caddy.upsertRoute(activeRoute(this.target(row)));
    if (missing.length > 0) throw new Error(`not complete (${missing.join('; ')})`);
  }

  private serverVersion?: string;

  // One Supavisor tenant per project, external_id = ref; clients log in as <pool_ref role>.<ref> (spec 5.5, README).
  async ensurePoolerTenant(row: ProjectRow, wait = true): Promise<void> {
    const { pooler, db, cfg } = this.deps;
    for (let i = 0; wait && i < 60 && !(await pooler.available()); i++) await sleep(2000);
    if (!(await pooler.available())) throw new Error('pooler (supavisor) is not reachable');
    if (!this.serverVersion) {
      const v = await db.admin.query<{ server_version: string }>('SHOW server_version');
      this.serverVersion = (v.rows[0]?.server_version ?? '17').split(' ')[0] ?? '17';
    }
    await pooler.putTenant({ ref: row.ref, database: dbName(row.ref), pgbouncerPassword: cfg.pgbouncerPassword, serverVersion: this.serverVersion });
  }

  private target(row: ProjectRow) {
    return { ref: row.ref, host: projectHost(this.deps.cfg, row.ref), storage: row.storage !== 'off', realtime: row.realtime !== 'off', functions: row.functions !== 'off' };
  }

  async ensureDatabase(row: ProjectRow, secrets: ProjectSecrets): Promise<void> {
    const ref = row.ref;
    const database = dbName(ref);
    const admin = this.deps.db.admin;
    if (!(await this.databaseExists(ref))) {
      await this.templateLock.run(async () => {
        if (row.realtime !== 'off') await this.ensureRealtimeTemplate();
        for (let attempt = 1; ; attempt++) {
          try {
            // closed to everyone until the ACL below is final: a fresh copy carries the default PUBLIC CONNECT, and another project's role
            // could otherwise connect in that window and keep its session after the REVOKE
            await admin.query(`CREATE DATABASE ${ident(database)} TEMPLATE multibase_template ALLOW_CONNECTIONS false`);
            return;
          } catch (err) {
            if (attempt >= 10 || !/being accessed by other users/.test(String(err))) throw err;
            await sleep(500);
          }
        }
      });
    }
    // database-level settings and ACLs are not copied by CREATE DATABASE (spec 5.5)
    await admin.query(`ALTER DATABASE ${ident(database)} SET "app.settings.jwt_exp" TO '3600'`);
    const stock = await admin.query<{ s: string }>(
      `SELECT unnest(setconfig) AS s FROM pg_db_role_setting rs JOIN pg_database d ON d.oid = rs.setdatabase
       WHERE d.datname = 'postgres' AND rs.setrole = 0`,
    );
    for (const { s } of stock.rows) {
      const eq = s.indexOf('=');
      const name = s.slice(0, eq);
      if (name === 'app.settings.jwt_exp' || name === 'app.settings.jwt_secret') continue;
      throw new Error(`stock postgres database carries setting ${name}; the copy rule for it is not implemented`);
    }

    const roles = projectRoles(ref, secrets, { storage: row.storage !== 'off', realtime: row.realtime !== 'off', functions: row.functions !== 'off', pooler: row.pooler !== 'off' });
    for (const role of roles) {
      const exists = ((await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role.name])).rowCount ?? 0) > 0;
      const parentSettings = (
        await admin.query<{ s: string }>(
          `SELECT unnest(setconfig) AS s FROM pg_db_role_setting rs JOIN pg_roles r ON r.oid = rs.setrole
           WHERE r.rolname = $1 AND rs.setdatabase = 0`,
          [role.parent],
        )
      ).rows.map((r) => r.s);
      for (const stmt of createRoleStatements(role, exists, parentSettings)) await admin.query(stmt);
    }
    for (const stmt of connectStatements(database, roles, row.pooler !== 'off' ? ['pgbouncer'] : [])) await admin.query(stmt);
    // only now, with PUBLIC revoked and the project's roles granted. Always run (idempotent): it also opens a database a crash left closed.
    await admin.query(`ALTER DATABASE ${ident(database)} WITH ALLOW_CONNECTIONS true`);
    // Roles that create objects in public get CREATE there (the stock image gives `postgres` only USAGE on public, measured) and the stock
    // default privileges, so PostgREST's roles see what they create, still subject to RLS:
    //   pool_<ref>: the owner's migrations through the pooler; dash_<ref>: Studio's table editor and SQL editor (also `postgres`, as the
    //   stock defaults for objects created by postgres/supabase_admin do, so members of postgres can use what the dashboard made)
    const creators = [
      { role: `dash_${ref}`, readers: 'postgres, anon, authenticated, service_role' },
      ...(row.pooler !== 'off' ? [{ role: `pool_${ref}`, readers: 'anon, authenticated, service_role' }] : []),
    ];
    await this.deps.db.asAdmin(database, async (c) => {
      // Studio's reads, per database (db/hardening.sql took pg_read_all_data away from postgres: it reached pg_authid cluster-wide)
      const present = (await c.query<{ nspname: string }>('SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = ANY($1)', [[...STUDIO_SCHEMAS]])).rows.map((r) => r.nspname);
      const flags = { storage: row.storage !== 'off', realtime: row.realtime !== 'off', functions: row.functions !== 'off', pooler: row.pooler !== 'off' };
      for (const stmt of dashReadStatements(ref, flags, present)) await c.query(stmt);
      for (const { role, readers } of creators) {
        await c.query(`GRANT CREATE ON SCHEMA public TO ${ident(role)}`);
        for (const obj of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) {
          await c.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(role)} IN SCHEMA public GRANT ALL ON ${obj} TO ${readers}`);
        }
      }
    });
  }

  async ensureContainers(row: ProjectRow, secrets: ProjectSecrets): Promise<void> {
    // the router is read once at container start: its sha256 is in the functions container's spec stamp, so a container started
    // with another router (even if the file was already rewritten before a crash) differs from the stamp and is replaced
    let routerHash: string | undefined;
    if (row.functions !== 'off') {
      await this.deps.functionsStore.init(row.ref);
      routerHash = await this.deps.functionsStore.routerHash();
    }
    for (const spec of containersFor(this.deps.cfg, row.ref, secrets, row.functions !== 'off', routerHash)) {
      await this.deps.docker.ensureImage(spec.image);
      // a container made from an older spec (new env, image, limits or router after an upgrade) is replaced; its data lives in the database
      const stamp = specStamp(spec);
      const have = await this.deps.docker.labelOf(spec.name, SPEC_LABEL);
      if (have !== undefined && have !== stamp) {
        log(`${spec.name}: spec changed, recreating`);
        await this.deps.docker.remove(spec.name);
      }
      const labelled = { ...spec, labels: { ...spec.labels, [SPEC_LABEL]: stamp, ...(this.deps.installId ? { [INSTALL_LABEL]: this.deps.installId } : {}) } };
      if (!(await this.deps.docker.exists(spec.name))) await this.deps.docker.create(labelled);
      await this.deps.docker.start(spec.name);
    }
  }

  async ensureStorageTenant(row: ProjectRow, secrets: ProjectSecrets, wait = true): Promise<void> {
    for (let i = 0; wait && i < 30 && !(await this.deps.storage.available()); i++) await sleep(2000);
    if (!wait && !(await this.deps.storage.available())) throw new Error('storage service is not reachable');
    const url = `postgres://stor_${row.ref}:${encodeURIComponent(secrets.passwords.stor)}@db:5432/${dbName(row.ref)}`;
    await this.deps.storage.registerTenant({ ref: row.ref, anonKey: secrets.anon_key, serviceKey: secrets.service_role_key, jwtSecret: secrets.jwt_secret, databaseUrl: url });
  }

  // Realtime's tenant migrations modify supautils-reserved roles, which only a superuser may do. They run once, as a superuser,
  // against the template through a throwaway tenant, so a project's own tenant finds every migration already applied (spec 5.5).
  // Caller holds templateLock. Marked with a database comment because the locked template cannot be queried.
  async ensureRealtimeTemplate(): Promise<void> {
    const { db, realtime } = this.deps;
    const marker = 'multibase: realtime schema pre-migrated';
    const done = await db.admin.query<{ c: string | null }>("SELECT shobj_description(oid, 'pg_database') AS c FROM pg_database WHERE datname = 'multibase_template'");
    if (done.rows[0]?.c === marker) return;
    for (let i = 0; i < 60 && !(await realtime.available()); i++) await sleep(2000);
    if (!(await realtime.available())) throw new Error('realtime service is not reachable; cannot pre-migrate the template');

    const tenant = { ref: TEMPLATE_TENANT, jwtSecret: randomHex(32), dbName: 'multibase_template', dbUser: 'supabase_admin', dbPassword: this.deps.cfg.superuserPassword };
    await db.admin.query('ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS true');
    try {
      await realtime.deleteTenant(tenant.ref);
      await realtime.registerTenant(tenant);
      await realtime.health(tenant.ref);
      const n = await realtime.settled(
        () => db.asAdmin('multibase_template', async (c) => Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM realtime.schema_migrations')).rows[0]?.n ?? 0)),
        50,
        180_000,
      );
      // a project's rt_ role is a member of supabase_realtime_admin, so it must own what its tenant migrator touches
      await db.asAdmin('multibase_template', async (c) => {
        await c.query('ALTER SCHEMA realtime OWNER TO supabase_realtime_admin');
        await c.query('ALTER TABLE realtime.schema_migrations OWNER TO supabase_realtime_admin');
      });
      log(`template: realtime schema pre-migrated (${n} migrations)`);
    } finally {
      await realtime.deleteTenant(tenant.ref).catch((e: unknown) => console.error(`[provision] removing template tenant: ${String(e)}`));
      await db.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'multibase_template'");
      await db.admin.query('ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS false');
    }
    await db.admin.query(`COMMENT ON DATABASE multibase_template IS ${lit(marker)}`);
  }

  // A crash inside ensureRealtimeTemplate skips its cleanup: the template stays open, and the tenant holding the superuser
  // password stays registered. Run at startup, before any project database is copied from the template.
  async recoverRealtimeTemplate(): Promise<void> {
    const { db, cfg, realtime } = this.deps;
    await this.templateLock.run(async () => {
      await db.admin.query('ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS false');
      await db.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'multibase_template'");
      if (!(await this.tenantRecorded('postgres', '_realtime.tenants', TEMPLATE_TENANT))) return;
      log('removing the temporary tenant an interrupted template migration left behind');
      // at stack boot Realtime starts after the control plane: with no API to ask, its stored row is removed directly
      if (cfg.realtimeEnabled && (await realtime.available())) await realtime.deleteTenant(TEMPLATE_TENANT);
      else await this.forgetRealtimeTenant(TEMPLATE_TENANT);
    });
  }

  // whether a shared service's own metadata holds a tenant (the table is missing until that service first ran)
  private async tenantRecorded(database: string, table: '_realtime.tenants' | '_supavisor.tenants' | 'public.tenants', ref: string): Promise<boolean> {
    return this.deps.db.asAdmin(database, async (c) => {
      if (!(await c.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [table])).rows[0]?.ok) return false;
      const key = table === 'public.tenants' ? 'id' : 'external_id'; // Storage names it id
      return ((await c.query(`SELECT 1 FROM ${table} WHERE ${key} = $1`, [ref])).rowCount ?? 0) > 0;
    });
  }

  private async forgetRealtimeTenant(ref: string): Promise<void> {
    // its extension rows (the stored database credentials) go with it: the foreign key cascades
    await this.deps.db.asAdmin('postgres', (c) => c.query('DELETE FROM _realtime.tenants WHERE external_id = $1', [ref]));
  }

  // Returns only once the tenant (JWT secret, database credentials) is gone: the API took the delete, or nothing is recorded.
  // With Realtime switched off there is no API and no process holding it, so the row is deleted directly.
  private async removeRealtimeTenant(ref: string): Promise<void> {
    const { cfg, realtime } = this.deps;
    if (cfg.realtimeEnabled && (await realtime.available())) return realtime.deleteTenant(ref);
    if (!(await this.tenantRecorded('postgres', '_realtime.tenants', ref))) return;
    if (cfg.realtimeEnabled) throw new Error(`realtime is unavailable and still holds the tenant of ${ref}; will retry`);
    await this.forgetRealtimeTenant(ref);
  }

  // Same rule for Supavisor, through which a tenant keeps the project database reachable.
  private async removePoolerTenant(ref: string): Promise<void> {
    const { pooler } = this.deps;
    if (!pooler.enabled) return;
    if (await pooler.available()) return pooler.deleteTenant(ref);
    if (await this.tenantRecorded('_supabase', '_supavisor.tenants', ref)) throw new PoolerRemovalPending(`pooler is unavailable and still holds the tenant of ${ref}; will retry`);
  }

  private realtimeTenant(row: ProjectRow, secrets: ProjectSecrets) {
    return { ref: row.ref, jwtSecret: secrets.jwt_secret, dbName: dbName(row.ref), dbUser: `rt_${row.ref}`, dbPassword: secrets.passwords.rt };
  }

  async ensureRealtimeTenant(row: ProjectRow, secrets: ProjectSecrets): Promise<void> {
    await this.deps.realtime.registerTenant(this.realtimeTenant(row, secrets));
  }

  // Key rotation (scripts/rotate-realtime-key.mjs): after Realtime restarts with a new DB_ENC_KEY every stored tenant
  // setting is unreadable, so each shared-realtime project's tenant is replaced from the registry's own secrets.
  async reregisterRealtimeTenants(): Promise<{ registered: string[]; failed: { ref: string; error: string }[] }> {
    if (!this.deps.cfg.realtimeEnabled) throw new ValidationError('realtime is not running in this stack (REALTIME_ENABLED=0)');
    for (let i = 0; i < 30 && !(await this.deps.realtime.available()); i++) await sleep(2000);
    if (!(await this.deps.realtime.available())) throw new ValidationError('realtime service is not reachable');
    const registered: string[] = [];
    const failed: { ref: string; error: string }[] = [];
    for (const listed of await this.deps.registry.list()) {
      if (listed.realtime === 'off') continue;
      await this.locked(listed.ref, async () => {
        const row = await this.deps.registry.get(listed.ref);
        if (!row || row.realtime === 'off' || (row.status !== 'ACTIVE' && row.status !== 'PAUSED')) return;
        try {
          await this.deps.realtime.replaceTenant(this.realtimeTenant(row, this.deps.registry.secretsOf(row)));
          registered.push(row.ref);
        } catch (err) {
          failed.push({ ref: row.ref, error: err instanceof Error ? err.message : String(err) });
        }
      });
    }
    log(`realtime tenants re-registered: ${registered.length} ok, ${failed.length} failed`);
    return { registered, failed };
  }

  async stopRuntime(row: ProjectRow): Promise<void> {
    await this.deps.caddy.upsertRoute(pausedRoute(row.ref, projectHost(this.deps.cfg, row.ref)));
    await this.deps.docker.stop(authName(row.ref));
    await this.deps.docker.stop(restName(row.ref));
    await this.deps.docker.stop(functionsName(row.ref));
    // a paused project is unreachable through the pooler too; resume registers the tenant again
    await this.removePoolerTenant(row.ref);
  }

  async waitHealthy(row: ProjectRow, secrets: ProjectSecrets, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      const h = await this.deps.health.check(row, secrets);
      if (h.ok) return;
      last = Object.entries(h.services)
        .filter(([, s]) => s.enabled && s.ok !== true)
        .map(([k, s]) => `${k}: ${s.detail}`)
        .join('; ');
      await sleep(2000);
    }
    throw new Error(`project ${row.ref} not healthy after ${timeoutMs / 1000}s (${last})`);
  }

  // Reverse of ensureRuntime. Order matters: route, containers, tenant, then DROP DATABASE (fails with sessions open), then roles.
  // purgeObjects: empty the project's Storage buckets first. Unless that is confirmed (the lookup or purge failed, or Storage is
  // unavailable) the teardown stops and keeps the Storage tenant and database, so a later purge can still reach the objects. The failure
  // is thrown (the delete is retried), except with bestEffort (rollback of a failed create): logged, and the caller goes on to set FAILED.
  async teardown(row: ProjectRow, secrets: ProjectSecrets | undefined, opts: { purgeObjects: boolean; bestEffort?: boolean }): Promise<void> {
    await this.deps.caddy.removeRoute(row.ref);
    await this.deps.docker.remove(authName(row.ref));
    await this.deps.docker.remove(restName(row.ref));
    await this.deps.docker.remove(functionsName(row.ref));
    await this.deps.functionsStore.removeProject(row.ref);
    const keepData = (what: string): void =>
      console.error(`[provision] [LOUD] ${row.ref}: could not purge Storage objects (${what}); keeping the Storage tenant and database, a delete of the project (or the next control-plane start) retries the purge`);
    let tenantLeft: Error | undefined;
    if (row.storage !== 'off') {
      const up = await this.deps.storage.available();
      if (opts.purgeObjects) {
        try {
          if (!up) throw new Error('storage service unavailable; cannot purge objects, will retry');
          // hasTenant throws on an indeterminate answer (a 5xx, a proxy page): the teardown stops here, the project stays DELETING and the
          // delete is retried, instead of treating "could not ask" as "no tenant" and dropping the database under the object files
          if (secrets && (await this.deps.storage.hasTenant(row.ref))) {
            // Storage refuses to delete a bucket a pending multipart upload refers to; the files go with the project's directory below
            await removeMultipartRecords(this.deps.db, row.ref, secrets);
            await this.deps.storage.purgeObjects(row.ref, secrets.service_role_key);
          }
        } catch (e) {
          // Objects are reached through the project database, and the tenant is deleted before the database is dropped: with no database
          // (a failed create that was already cleaned up) there is nothing to keep, so the rest of the teardown runs
          if (await this.databaseExists(row.ref)) {
            if (!opts.bestEffort) throw e;
            return keepData(e instanceof Error ? e.message : String(e));
          }
        }
      }
      if (up) await this.deps.storage.deleteTenant(row.ref);
      // no API and nothing left to purge, but the tenant (with the project's keys) must still go: the row is what comes back for it
      else if (await this.tenantRecorded('multibase_storage', 'public.tenants', row.ref)) tenantLeft = new Error(`storage is unavailable and still holds the tenant of ${row.ref}; will retry`);
      // only reached when nothing is left to purge through the API: what it never removes (upload sidecars and parts) goes too
      await this.deps.storageFiles.removeProject(row.ref);
    }
    // both throw while the service still holds the tenant: the database and the row stay, and the delete is retried
    if (row.realtime !== 'off') await this.removeRealtimeTenant(row.ref);
    if (row.pooler !== 'off') await this.removePoolerTenant(row.ref);
    await this.dropDatabaseAndRoles(row.ref);
    // thrown last, so everything else is already gone and only the tenant keeps the delete pending
    if (tenantLeft) throw tenantLeft;
  }

  private async databaseExists(ref: string): Promise<boolean> {
    return ((await this.deps.db.admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName(ref)])).rowCount ?? 0) > 0;
  }

  async dropDatabaseAndRoles(ref: string): Promise<void> {
    // an active logical replication slot (Realtime) blocks DROP DATABASE
    await this.deps.db.admin.query(
      `SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = $1 AND active_pid IS NOT NULL`,
      [dbName(ref)],
    );
    await this.deps.db.admin.query(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = $1 AND NOT active`, [dbName(ref)]);
    await this.deps.db.admin.query(`DROP DATABASE IF EXISTS ${ident(dbName(ref))} WITH (FORCE)`);
    for (const role of allRoleNames(ref)) {
      // DROP OWNED also revokes the role's privileges on shared objects such as the GRANT SET ON PARAMETER of rt_ roles
      const exists = ((await this.deps.db.admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount ?? 0) > 0;
      if (exists) await this.deps.db.admin.query(`DROP OWNED BY ${ident(role)}`);
      await this.deps.db.admin.query(`DROP ROLE IF EXISTS ${ident(role)}`);
    }
  }

  // Resources with no registry row (spec 5.3 reconcile): nothing to purge objects with, the registry is gone.
  // The runtime (route, containers, pooler and Realtime tenants: all rebuilt from a registry row) always goes. The DATA (functions
  // source, Storage tenant and files, database and roles) goes only with purgeData: an orphan can be a live project that a restored, older
  // registry does not know, and its data is then the only copy (reconcile passes purgeData = MULTIBASE_RECONCILE_PRUNE=1).
  async removeOrphan(ref: string, opts: { purgeData: boolean }): Promise<void> {
    await this.deps.caddy.removeRoute(ref);
    await this.deps.docker.remove(authName(ref));
    await this.deps.docker.remove(restName(ref));
    await this.deps.docker.remove(functionsName(ref));
    if (this.deps.cfg.realtimeEnabled && (await this.deps.realtime.available())) await this.deps.realtime.deleteTenant(ref);
    if (await this.deps.pooler.available()) await this.deps.pooler.deleteTenant(ref);
    if (!opts.purgeData) return;
    await this.deps.functionsStore.removeProject(ref);
    if (await this.deps.storage.available()) await this.deps.storage.deleteTenant(ref);
    await this.deps.storageFiles.removeProject(ref);
    await this.dropDatabaseAndRoles(ref);
  }
}


