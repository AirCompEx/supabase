# multibase — multi-tenant self-hosted Supabase (design)

Status: draft for review (gate run 1 findings applied) · Date: 2026-12-11 · Owner: Yahya

## 1. Intent and why

Self-hosted Supabase runs **one project per stack**. The stock compose file starts 11 containers
(studio, api-gw, auth, rest, realtime, storage, imgproxy, meta, functions, db, supavisor —
`docker/docker-compose.yml` in `supabase/supabase`). Ten to twenty separate apps would mean 110–220
containers. The hosted platform does not pay that cost: Postgres is per project, but Realtime,
Storage and the pooler are multi-tenant services shared across projects.

multibase is a thin layer on top of the open-source images that gives the self-hosted setup the same
shape: **many isolated projects, a few shared services, and a dashboard to create and manage
projects.** The user is one person who owns every app; each app has its own private user pool.

## 2. Goals, non-goals, anti-goals

Goals
- G1. Create, list, pause, resume and delete a project from the dashboard in one click, no manual compose edits.
- G2. **Per-project isolation of identity:** a user (and a token) of project A can never authenticate to, or read data from, project B.
- G3. **Per-project isolation of data:** one database per project, reachable only with that project's own login roles (§5.5).
- G4. Shared multi-tenant services (A+): one Realtime, one Storage (+ imgproxy), one pooler (Supavisor), one pg-meta, one Studio, one gateway for all projects.
- G5. Per-project cost ≈ 2 containers (auth + rest) instead of 11; Edge Functions optional per project; Realtime/Storage fall back to a dedicated container only when the shared service cannot register a tenant (§4).
- G6. A dashboard with a flat project list, a "New project" form and a project home with per-service health, modelled on the hosted dashboard.
- G7. Runs on the owner's Windows PC (Docker Desktop) for the test phase.

Non-goals
- Hosting apps for other people (no hostile-tenant isolation); no billing, no organizations/teams, no regions, no branching, no backups UI, no read replicas.
- High availability, multi-node, multi-host.
- Forking Supabase's code beyond the minimum Studio patch set.

Anti-goals (a failure even if it "works")
- A design where a bug in one project's config lets its tokens work on another project.
- A patch set against Studio so large that upstream updates can no longer be merged.
- Hand-edited per-project files as the source of truth (the registry is the source of truth).

## 3. Constraints

- All apps are owned by the user (trusted); 10–20 projects expected.
- Each project needs its own address: Realtime picks the tenant from the **subdomain**
  (`docker/docker-compose.yml`, realtime service comment). Local test uses `<ref>.localhost`.
- Test host is Windows 11 + Docker Desktop; the stack must work with only loopback exposure.
- Images are upstream's, with the versions of the stock compose file (`docker/docker-compose.yml`) except where a spike measured a newer tag: the database image is `public.ecr.aws/supabase/postgres:17.12.0.006`, the tag the role measurements in §5.5 were taken on (the stock file's 17.6.1.136 was not measured). GoTrue is v2.199.0 and PostgREST v14.18 (both measured in S0b). The upstream commit the stock claims were read at is recorded when the Studio spike (S0d) pins its checkout.

## 4. Approaches considered

| | Approach | Verdict |
|---|---|---|
| B | One full stock stack per project (today) | Rejected — the cost being escaped |
| C | One database, schema per project, shared auth | Rejected — one user pool, fails G2 |
| A | One Postgres, DB per project, auth+rest per project, shared Studio/meta | Subset of the chosen design |
| **A+** | **A, plus shared multi-tenant Realtime, Storage and Supavisor** | **Chosen** (user's stated goal) |

A+ depends on three upstream services accepting more than one tenant on a self-hosted install.
Evidence today (read, not run): Supavisor creates tenants by `external_id` in `docker/volumes/pooler/pooler.exs`;
Realtime v2.177.1 serves `resources("/tenants")` under `/api` (`lib/realtime_web/router.ex`), guarded by a
JWT signed with `API_JWT_SECRET`, and picks the tenant from the first label of the request host
(`lib/realtime/database.ex:433-439`, `get_external_id/1`); Storage v1.98.7 has `IS_MULTITENANT` / `MULTITENANT_DATABASE_URL`,
takes the tenant from `X-Forwarded-Host` matched against `REQUEST_X_FORWARDED_HOST_REGEXP`, and registers
tenants on its admin port (default 5001, `apikey` header from `ADMIN_API_KEYS`, `POST /tenants/:tenantId` with
`anonKey`, `databaseUrl`, `jwtSecret`, `serviceKey` required) (`src/config.ts`, `src/http/plugins/tenant-id.ts`,
`src/http/routes/admin/tenants.ts`). None has been run as multi-tenant here. Each is therefore a
**spike with a fallback** (see §8): if a shared service cannot register tenants, that service runs
as a dedicated per-project container for that project, and the project's flag column (`dedicated`, §5.3) records it. Supavisor has **no dedicated fallback**: if S0c shows it cannot register a tenant, the project's `pooler` flag is `off` and apps connect to Postgres directly through their own roles (nothing else depends on the pooler).

## 5. Architecture

### 5.1 Shared services (one instance each)
- `db` — `supabase/postgres`, one cluster. Databases: `postgres` (holds Realtime's own `_realtime` schema, as stock — `docker/volumes/db/realtime.sql`, `DB_NAME: ${POSTGRES_DB}`), `_supabase` (Supavisor's `_supavisor` schema, as stock), `multibase` (registry), `multibase_template`, and one `app_<ref>` per project. Where Storage's multi-tenant registry lives is decided by spike S0c.
- `meta` — one `supabase/postgres-meta`. Studio sends a connection string per request, encrypted, in the `x-connection-encrypted` header (`apps/studio/lib/api/self-hosted/query.ts`); pg-meta v0.100.1 decrypts that header per request and connects with it (`src/server/utils.ts:30-33`), so one meta serves every database. Studio builds that string today from process-wide constants (`lib/api/self-hosted/util.ts`, `constants.ts`); §6 change 2 makes it per project.
- `realtime`, `storage` (+ `imgproxy`), `supavisor` — shared, multi-tenant, one tenant per project (`external_id = <ref>`).
- `gateway` — Caddy, driven through its admin API (default `localhost:2019`; a listener reachable from another container needs `admin.listen`, and the admin API enforces origin/host unless `origins` is set; routes carrying an `@id` are addressable at `/id/<id>`; concurrent writers use `Etag`/`If-Match` — Caddy docs `api.md`, `admin.go`, master; the Caddy image version is not pinned yet and is chosen, and pinned, when scaffolding). Routes `<ref>.localhost` paths to the right backend (§5.4). Caddy's admin API listens on `multibase-control` only (§7).
- `studio` — the dashboard (§6), at `studio.localhost`.
- `controlplane` — the only component with the Docker socket (§5.3).

### 5.2 Per-project services
- `auth-<ref>` — `supabase/gotrue`, env: `GOTRUE_DB_DATABASE_URL` as the project's own login role `auth_<ref>` on `app_<ref>`, own `GOTRUE_JWT_SECRET`, `API_EXTERNAL_URL=http://<ref>.localhost/auth/v1` (the stock value carries the `/auth/v1` path — `docker/.env.example:110` — and is also the JWT issuer, `GOTRUE_JWT_ISSUER`), plus the stock `GOTRUE_DB_DRIVER`, `GOTRUE_API_HOST/PORT=9999`.
- `rest-<ref>` — `postgrest/postgrest`, env: `PGRST_DB_URI` as the project's login role `pgrst_<ref>`, own `PGRST_JWT_SECRET`, plus the stock `PGRST_DB_SCHEMAS`, `PGRST_DB_ANON_ROLE=anon`, `PGRST_SERVER_PORT=3000` and `PGRST_ADMIN_SERVER_PORT` (the `--ready` probe in §5.3 only works when the admin server port is configured — PostgREST v14.18 `src/PostgREST/Client.hs`).
- `functions-<ref>` — optional (edge-runtime); not tenant-aware as far as known (unverified — edge-runtime image source is not in the local clone and was not checked), so always per project. It connects with its own role `fn_<ref>`, never `postgres` (§5.5).
- `realtime-<ref>`, `storage-<ref>` — exist only when the project's flag is `dedicated` (the §4 fallback). They run on `multibase-apps`, connect with their own project roles from the §5.5 table, and are swept by reconcile (§5.3) and checked by the §9 network test like every other per-project container.
- Each project has: random JWT secret, `anon` and `service_role` keys (HS256 JWTs signed with that secret, same claim shape as upstream `docker/utils/generate-keys.sh`; the newer `sb_publishable_`/`sb_secret_` keys are not issued in v1 — upstream's gateway translates them, ours does not), and its own database login roles with their own random passwords (the §5.5 table).

Isolation of identity (G2) comes from the per-project JWT secret: PostgREST and GoTrue of project B
reject tokens signed with A's secret; the Realtime and Storage tenants hold the same per-project secret.

### 5.3 Control plane
- A small TypeScript service (builder's call on framework). Owns the **registry**: database `multibase`, owned by role `multibase_cp`. `CONNECT` is revoked from `PUBLIC` on `multibase`, `postgres`, `_supabase` and `multibase_template`; only the roles that need each database are granted it; RLS is enabled on `projects` with no policies (deny by default). Table:

      projects(
        ref        text PRIMARY KEY CHECK (ref ~ '^[a-z]{10}$'),
        name       text NOT NULL,
        status     text NOT NULL CHECK (status IN
                     ('CREATING','ACTIVE','PAUSING','PAUSED','RESUMING','DELETING','FAILED')),
        realtime   text NOT NULL CHECK (realtime  IN ('off','shared','dedicated')),
        storage    text NOT NULL CHECK (storage   IN ('off','shared','dedicated')),
        functions  text NOT NULL CHECK (functions IN ('off','dedicated')),
        pooler     text NOT NULL CHECK (pooler    IN ('off','shared')),
        secrets    bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )

  `ref` is random (ten lowercase letters), a single DNS label, so `app_<ref>` fits Postgres's 63-byte identifier limit; `name` is the display name only (free text, not unique). `status` holds the **lifecycle** state only; health is computed on read (below), never stored. Adding a status needs a migration that updates the CHECK. The control plane writes `updated_at` explicitly on every status change (the column default only covers insert). `secrets` is AES-256-GCM over a JSON object (`jwt_secret`, `anon_key`, `service_role_key`, and the password of every project role in the §5.5 table), with a key id in its first byte. **Master key:** generated at first run into the gitignored `.env` (variable read only by the control plane, key id 1) and shown once; the owner must back it up, because with it lost every project's secrets are unreadable (key rotation is out of scope for v1). The control plane refuses to start when a registry row names a key id it has no key for. The flag columns say, per service, `off`, `shared` (tenant on the shared service) or `dedicated` (own container, the §4 fallback; `pooler` has no `dedicated`).
- HTTP API (internal, on `multibase-control`, bearer token):
  `POST /projects`, `GET /projects`, `GET /projects/:ref`, `DELETE /projects/:ref`,
  `POST /projects/:ref/pause`, `POST /projects/:ref/resume`, `GET /projects/:ref/health`,
  `DELETE /projects/:ref/users/:userId` (per-user erasure, below).
- **Per-user erasure** (`DELETE /projects/:ref/users/:userId`), in this order: (1) delete the user's Storage objects through the project's Storage tenant (objects whose `owner_id` is the user — `storage.objects`), (2) `DELETE /auth/v1/admin/users/<id>` on the project's GoTrue (cascades to identities, sessions, refresh tokens, MFA factors, one-time tokens, WebAuthn rows and OAuth consents — measured, §Personal data item 3), (3) delete the rows GoTrue leaves behind because they have no foreign key to `auth.users`: `auth.audit_log_entries` where `payload->>'actor_id'` is the user, and `auth.flow_state` where `user_id` is the user. The §9 erasure test checks every `auth.*` table with a `user_id`, `ip_address`, `email` or `phone` column.
- Creating a project is a **sequence of idempotent steps with rollback**, status `CREATING → ACTIVE | FAILED`:
  1. generate ref, secrets and keys, and **insert the registry row first** (`CREATING`, `secrets` encrypted) before any other side effect;
  2. `CREATE DATABASE app_<ref> TEMPLATE multibase_template`, re-apply database-level settings, create the project's login roles and `CONNECT` grants (§5.5);
  3. start `auth-<ref>` and `rest-<ref>` (labels `multibase.project=<ref>`, network `multibase-apps`);
  4. register the Supavisor, Realtime and Storage tenants (per the flag columns), or start `realtime-<ref>` / `storage-<ref>` when a flag is `dedicated`;
  5. add the Caddy routes;
  6. wait for health, set `ACTIVE`.
- **Pause** (`PAUSING → PAUSED`): stop the project's own containers; its Caddy route answers 503; database, tenants and Storage objects are kept. **Resume** (`RESUMING → ACTIVE`) starts them again.
- **Delete** (`DELETING`) reverses the steps and ends with: remove the Storage tenant **and purge its objects**, remove the Realtime and Supavisor tenants, containers, routes and volumes, `DROP DATABASE` (fails while any session is connected unless `WITH (FORCE)`; so the project's containers and tenants go first), drop the project's login roles (`DROP ROLE` fails while the role still owns objects or holds privileges in any database of the cluster, which `DROP DATABASE` has already cleared; it removes the role's memberships by itself — PostgreSQL 17 `drop_database.sgml`, `drop_role.sgml`), delete the registry row last.
- On start the control plane **reconciles**: registry ↔ running containers ↔ Caddy routes ↔ tenants ↔ databases ↔ roles; the registry wins. Any `app_*` database, `auth-*`/`rest-*`/`functions-*`/`realtime-*`/`storage-*` container, route, tenant or project role with no registry row is removed; a `CREATING`/`PAUSING`/`RESUMING`/`DELETING` row left by a crash is rolled forward or back. **Guard:** if the registry holds no rows but `app_*` databases exist, reconcile logs it and removes nothing unless `MULTIBASE_RECONCILE_PRUNE=1` is set, so pointing the control plane at an empty or wrong registry cannot wipe the projects.
- Project health is computed on read by `GET /projects/:ref/health` from per-service probes (database: `select 1` as the project's `pgrst_` role; auth `/health`; rest `--ready`; realtime tenant health; storage `/status`; functions: the `functions-<ref>` container's state, only when `functions` is `dedicated`); it is never written to the registry.

### 5.4 Routing (per project, on `<ref>.localhost`)
| Path | Backend |
|---|---|
| `/auth/v1/*` | `auth-<ref>:9999` (prefix stripped) |
| `/rest/v1/*` | `rest-<ref>:3000` (prefix stripped) |
| `/realtime/v1/api/*` | not exposed (tenant admin API; stock Envoy blocks `/realtime/v1/api/tenants` and `/realtime/v1/api/openapi`) — the control plane calls `realtime:4000/api/tenants` directly on `multibase-control` |
| `/realtime/v1/*` | shared `realtime:4000` (`realtime-<ref>:4000` when the project's `realtime` flag is `dedicated`), prefix rewritten to `/socket/` (as stock Envoy), Host header preserved — Caddy passes `Host` through unmodified by default (tenant = first label of the host, so a ref must be a single DNS label) |
| `/storage/v1/*` | shared `storage:5000` (`storage-<ref>:5000` when the project's `storage` flag is `dedicated`); on the shared service the tenant is taken from `X-Forwarded-Host` (Caddy `reverse_proxy` sets it by default) matched by `REQUEST_X_FORWARDED_HOST_REGEXP` |
| `/functions/v1/*` | `functions-<ref>:9000`, only if enabled |

The stock Envoy/Kong key-check gateway is replaced by Caddy; key validation is done by PostgREST/GoTrue (JWT) plus RLS. The Caddyfile structure and the dashboard `basic_auth` block are taken from upstream's Caddy overlay (`docker/docker-compose.caddy.yml`, `docker/volumes/proxy/caddy/Caddyfile`); only the admin-API-driven per-project routes are new.

### 5.5 Database template, roles and credentials
`multibase_template` is a database initialised exactly as the stock image initialises the `postgres`
database (schemas, extensions, grants, `pgbouncer.get_auth`, etc.), then closed to connections so
`CREATE DATABASE … TEMPLATE` works (it fails while any other session is connected to the template; `datallowconn = false` locks new connections out — PostgreSQL 17 `create_database.sgml`, `manage-ag.sgml`). Database-level settings (`ALTER DATABASE … SET`) and database-level `GRANT`s are **not** copied by `CREATE DATABASE`, so the control plane re-applies them per new database: at least the stock `ALTER DATABASE postgres SET "app.settings.jwt_exp"` (`docker/volumes/db/jwt.sql`) and the `CONNECT` grants below. Built in S0a (measured 2026-12-11): terminate the `pg_net` worker and `pg_cron` launcher sessions on `postgres`, `CREATE DATABASE multibase_template TEMPLATE postgres`, then `ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS false IS_TEMPLATE true`; the sessions can reconnect between the two statements, so the build retries.

**Roles and credentials.** Postgres roles are cluster-wide, so isolation is built from per-database `CONNECT`:
- **Every role that connects to `app_<ref>`** — nothing else may; the control plane creates them, with random passwords stored in `secrets` (§5.3):

  | Role | Used by | Granted (`WITH INHERIT TRUE, SET TRUE`) | Own role-level settings (not inherited) | Holder of the password | Status |
  |---|---|---|---|---|---|
  | `auth_<ref>` | `auth-<ref>` | `supabase_auth_admin` | `search_path=auth` | that container | measured, S0b |
  | `pgrst_<ref>` | `rest-<ref>`, health probe | `authenticator` | `statement_timeout=8s`, `lock_timeout=8s` | that container, control plane | measured, S0b |
  | `fn_<ref>` | `functions-<ref>` | `service_role` only — never `postgres` | none | that container | to measure, P2 |
  | `dash_<ref>` | Studio → meta (SQL editor, table editor) | `postgres` (a non-superuser in the measured image) | `search_path="$user", public, extensions` | control plane, which mints the per-request encrypted connection string (§5.1); Studio and meta never store it | to measure, P3 |
  | `stor_<ref>` | Storage tenant (shared `storage`, or `storage-<ref>`) | `supabase_storage_admin` | `search_path=storage` | the tenant row in Storage; `storage-<ref>` if dedicated | measured, S0c (storage-api v1.96.0): registered 2 tenants (`POST /tenants/<ref>` → 201), migrations ran as `stor_<ref>`, A's token on B's tenant → `signature verification failed`, unknown tenant → `TenantNotFound` |
  | `rt_<ref>` | Realtime tenant (shared `realtime`, or `realtime-<ref>`) | `LOGIN REPLICATION`, owner of the project's `realtime` schema, `GRANT SET ON PARAMETER log_min_messages`; and what S0c still has to find | per S0c | the tenant row in Realtime; `realtime-<ref>` if dedicated | partly measured, S0c (realtime v2.181.0, which needs `METRICS_JWT_SECRET`): the tenant API works and tenant migrations get as far as `channels`/`broadcasts`/`presences`, then fail because the migrations modify the supautils-reserved role `supabase_realtime_admin` ("role memberships are reserved, only superusers can grant them"). Plan: pre-migrate the `realtime` schema in `multibase_template` once, as a superuser, through a throwaway tenant, so a project's tenant migrations are no-ops; fallback is an owner decision (§11.4) |
  | `pgbouncer` (one, cluster-wide) | Supavisor `auth_query` (`pgbouncer.get_auth`) | stock | stock | Supavisor only | stock role; its password is replaced |
  | `supabase_admin` (superuser) | control plane (provisioning) only | — | — | control plane only | measured: the only superuser |

  The shared services hold credentials that reach every project's database by design (a Realtime or Storage defect could therefore cross projects); per-project roles keep each tenant's credentials unable to reach another project's database through the role system, and that is what the §9 role test checks.
- **Role-level settings are not inherited through membership** (measured: GoTrue as `auth_<ref>` without `search_path=auth` created `schema_migrations` in `public` and failed with `permission denied for schema public`). The control plane copies the stock role's settings onto each project role. The table's fourth column lists what S0b set; the stock roles carry more (measured 2026-12-11 on `pg_db_role_setting`, same image): `authenticator` also `session_preload_libraries=supautils, safeupdate`, `supabase_auth_admin` also `idle_in_transaction_session_timeout=60000` and `log_statement=none`, `supabase_storage_admin` also `log_statement=none`. S0b did not copy those; under the rule above they are copied too. PostgreSQL 17 `alter_role.sgml`: role-specific settings "take effect only at login" and `SET ROLE` does not process them, so a member role never gets its parent's settings.
- **CONNECT.** `CONNECT` is revoked from `PUBLIC` on every `app_<ref>`, on `template1`, `multibase_template`, `multibase`, `postgres` and `_supabase`, and granted only to the roles that table row names. The stock parent roles are never granted `CONNECT` on any `app_*` database, so membership does not leak access to another project's database. Measured on `app_<ref>`: only the project's two roles and the `supabase_admin` superuser could connect.
- **Stock login roles.** Every stock role that can log in and is replaced above is made `NOLOGIN` (`authenticator`, `supabase_auth_admin`, `supabase_storage_admin`, `postgres`, `supabase_etl_admin`, `supabase_read_only_user`, `supabase_replication_admin`); the two that stay login (`supabase_admin`, `pgbouncer`) get random passwords distinct from each other and from the stock `POSTGRES_PASSWORD`. In the stock compose one `${POSTGRES_PASSWORD}` is the superuser's and every service role's (`docker/docker-compose.yml`, e.g. `PG_META_DB_PASSWORD`, `SUPABASE_DB_URL`); here it is used by nothing. Whether the image tolerates `NOLOGIN` on those roles is checked in S0a. Realtime's `API_JWT_SECRET` and Storage's `ADMIN_API_KEYS` are separate random values known only to the control plane — never any project's JWT secret or service key (stock wires Realtime's to the project secret, compose lines 329 and 614).
- **No path to a superuser — measured, and tested.** A member can `SET ROLE` to an indirect parent through any chain of grants each `SET TRUE` (PostgreSQL 17 `GRANT`), and `SET ROLE` ignores `CONNECT`. On `public.ecr.aws/supabase/postgres:17.12.0.006`: `supabase_admin` is the only superuser; `authenticator` is `NOINHERIT` and a member of `anon`, `authenticated` and `service_role` only; `supabase_auth_admin` has no memberships; `supabase_storage_admin` is a member of `authenticator`; `postgres` is not a superuser, but it is a member (`INHERIT`, `SET`) of `anon`, `authenticated`, `authenticator`, `service_role`, `pg_create_subscription`, `pg_monitor`, `pg_read_all_data`, `pg_signal_backend` and `supabase_privileged_role`, holds `ADMIN` on `authenticator`, `anon`, `authenticated`, `service_role` and the four `pg_` roles, and has the attributes `CREATEROLE`, `CREATEDB`, `REPLICATION` and `BYPASSRLS` (measured 2026-12-11; `supabase_auth_admin` and `supabase_storage_admin` also have `CREATEROLE`, with no `ADMIN` grants). So none of the table's roles has a chain to `supabase_admin`, but `dash_<ref>` (through `postgres`) can signal other projects' non-superuser sessions (`pg_signal_backend` — PostgreSQL 17 `user-manag.sgml`) and create roles and databases cluster-wide; that is not a superuser path and the §9 role test does not detect it; whether to accept or restrict it is an open owner decision. In S0b, as `pgrst_<ref>`, `SET ROLE supabase_admin` failed (`permission denied to set role`) and `SET ROLE anon` worked; as `auth_<ref>`, `SET ROLE postgres` failed. Because a later image tag could change those memberships, the §9 role test asserts the invariant on every project role (no `SET` or `USAGE` path to a superuser or to another project's roles).
- **Fallback.** If a role in the "to measure" rows cannot work as a member role, the first fallback is a per-project owner role holding a copy of the needed grants (never a copy of a superuser's); if that also fails, the design returns to the owner (§11.4) instead of reverting silently to shared passwords or a superuser.

## 6. Dashboard (multi-tenant UI)

Basis: Studio self-hosted already exposes a stub platform API and project-scoped routes.
- `apps/studio/routes/api/platform/projects/index.ts` returns a hard-coded `[DEFAULT_PROJECT]`.
- `apps/studio/lib/api/self-hosted/settings.ts` hard-codes one project (`ref: 'default'`, `db_name: 'postgres'`, one JWT secret).
- Routes already carry `$ref` (`projects/$ref`, `pg-meta/$ref`), so URLs are already per project.

Change set (kept as a small patch series on a pinned upstream commit):
1. `projects` list/detail/settings handlers read from the control plane instead of constants.
2. `pg-meta/$ref/query` and the connection-string helper use the project's database and its `dash_<ref>` role (§5.5), with the password fetched from the control plane per request instead of Studio's process-wide `POSTGRES_PASSWORD`.
3. `organizations` returns one fixed organization (no org UI).
4. A "New project" page: name, toggles **Realtime / Storage / Edge Functions**; no region, no organization, no GitHub, no database-password field (credentials are generated, §5.3).
5. Project list page: search, sort, grid/list, status, "New project"; project card shows name, status, enabled services.
6. Project home: API URL with Copy, status badge with per-service health popover (Database, PostgREST, Auth, Realtime, Storage, Edge Functions), pause/resume/delete in settings.

The field lists in changes 4–6 are the complete scope of the first version; any further field the hosted dashboard shows is out of scope until added here. Reference for the look: the hosted dashboard, inspected read-only on 2026-12-11 (breadcrumb of switchers, projects page, new-project form, project home with service-health popover). Only layout was used; no keys, names or emails were recorded.

**Risk:** whether Studio can be built from the pinned monorepo commit inside a reasonable Docker build, and
how far the patch set spreads, is unknown until spiked. **Fallback:** a small purpose-built dashboard
(project list, create, health) that links into stock Studio per project. **The first test build ships this thin dashboard** (§11), because it needs only the control-plane API; the Studio patch series then replaces it if S0d succeeds.

## 7. Security model (trusted-owner scope)

- Everything binds to `127.0.0.1`; only Caddy's public listener is published (port 80, later 443).
- **Two Docker networks.** `multibase-control` carries the control plane, Studio, meta, Caddy's admin API, the Realtime/Storage/Supavisor admin ports and the database. `multibase-apps` carries only the database, Caddy's public listener and the per-project containers (`auth-<ref>`, `rest-<ref>`, `functions-<ref>`, and `realtime-<ref>` / `storage-<ref>` when dedicated). Per-project containers never join `multibase-control`, so a request from project code cannot reach Caddy's admin API, meta, the control plane or the shared services' admin ports.
- Only `controlplane` mounts the Docker socket; it listens on `multibase-control` (Studio reaches it there) with a bearer token.
- Studio has no login of its own: stock basic auth is done by the Envoy gateway (`DASHBOARD_USERNAME`, `basic_auth` filters in `docker/volumes/api/envoy/lds.template.yaml`), which §5.4 replaces — so Caddy applies `basic_auth` on `studio.localhost`. Studio talks to the control plane with its token.
- All secrets (DB passwords, JWT secrets, master key, dashboard password) are random, generated at first run, never printed to logs; the registry stores project secrets encrypted. The dashboard credentials are written once to a gitignored `.env` and shown once.
- Out of scope: hostile projects, container escape, multi-user dashboard.

## 8. Phases and spikes

| Phase | Content | Exit test |
|---|---|---|
| S0 spikes | S0a template DB from an initialised stock `postgres` (**done 2026-12-11: builds, after terminating the `pg_net` worker and `pg_cron` launcher sessions that hold `postgres`; `NOLOGIN` on stock roles still to check**); S0b second GoTrue/PostgREST pair on its own DB + secret and its own member login roles (**done 2026-12-11: passes — §5.5, §9 results**); S0c register a 2nd tenant in Supavisor, Realtime, Storage, with per-project roles (**Storage done 2026-12-11: passes; Realtime partly (§5.5 `rt_<ref>` row); Supavisor open**); S0d build patched Studio (open) | each answers yes/no in writing; failures pick the fallback; **S0b exit also asserts the §5.5 invariant: for every `auth_`/`pgrst_`/`fn_<ref>`, `pg_has_role(role, s, 'SET')` and `'USAGE'` are false for every superuser and every other project's role** |
| P1 core | control plane (registry, create/delete, reconcile), Caddy routing, auth + rest per project | isolation test (§9) passes for 2 projects |
| P2 shared services | tenants registered in Supavisor / Realtime / Storage per flag column | realtime and storage work for 2 projects, cross-tenant denied |
| P3 dashboard | Studio patch series (§6) | create / pause / resume / delete from the UI |
| P4 scale | 10 then 20 projects | measured RAM and container count recorded |

## 9. Test plan

- **Identity isolation:** sign up in A; use A's access token against B's `/auth/v1/user` and `/rest/v1/*` → 401/403. Same for Realtime and Storage tenants.
- **Data isolation:** a table created in A is absent from B; connecting as any of A's roles (§5.5 table) to `app_<B>` fails with a permission error. **Measured 2026-12-11 (S0b, two projects):** A's token against B's GoTrue → 403, against B's PostgREST → 401; A's user logging in on B → 400; `auth.users` rows A=1, B=0; `pgrst_<A>` → `app_<B>` → `permission denied for database`.
- **Role test (the §5.5 invariant):** for every project role `r`, `pg_has_role(r, s, 'SET')` and `pg_has_role(r, s, 'USAGE')` are false for each superuser and for every other project's roles; `SET ROLE supabase_admin` fails as every project role (measured for `pgrst_`/`auth_` in S0b); `select rolname from pg_roles where rolcanlogin` lists only the project roles, `supabase_admin`, `pgbouncer` and `multibase_cp`; no per-project container's `docker inspect` environment holds the `supabase_admin` or `pgbouncer` password or the stock `POSTGRES_PASSWORD`.
- **Network isolation:** from a throwaway container on `multibase-apps`, connections to Caddy's admin port, meta, the control plane and the Realtime/Storage admin ports fail; `docker inspect` of every per-project container shows no superuser password in its environment.
- **Lifecycle:** create → healthy → pause → resume → delete leaves no database, role, container, route, tenant, volume or Storage object (verified by listing each).
- **Per-user erasure:** call `DELETE /projects/:ref/users/:userId` (§5.3) for a user who has uploaded a file and signed in; then query every `auth.*` table with a `user_id`, `ip_address`, `email` or `phone` column (listed in §Personal data item 3) and that user's Storage objects: none may remain.
- **Failure/rollback:** kill the control plane mid-create; on restart reconcile ends in either a healthy project or a clean removal (no orphan database, role, container or tenant).
- **Scale:** record RAM per project and total containers at 1, 10, 20 projects.
- Test hosts: `<ref>.localhost` resolves in browsers; on the owner's Windows 11 PC `curl.exe` and .NET `Dns.GetHostAddresses` also resolve `*.localhost` to `::1` / `127.0.0.1` without `--resolve` (checked 2026-12-11 with `multibase-test.localhost`; `curl` tries `::1` first, so the Caddy port must also accept IPv6 loopback or fall back to `127.0.0.1`).

## 10. Decisions taken (each is a call, not user-agreed unless marked)

- User-agreed: A+ is the goal; all apps are the owner's; separate user pools; flat project list, no organizations; create form = name + service toggles; local PC for the test; per-project subdomain addresses; dashboard modelled on the hosted one; per-project database roles (the owner answered "yes" to the combined "fixes and per-project roles" question after gate run 1).
- My calls (veto welcome): pause = stop containers, route answers 503, data kept; `ref` is ten random lowercase letters and `name` is display-only; dashboard login is generated at first run and shown once; Storage or Realtime staying a dedicated container is accepted if S0c fails; Supavisor has no fallback (the pooler is simply `off`); separate control-plane service (keeps Studio patches small); the control plane provisions as the `supabase_admin` superuser; Caddy via admin API; registry in the shared Postgres with encrypted secrets; TypeScript for the control plane; patch series on a pinned upstream commit; the two-network layout in §7; `fn_<ref>` limited to `service_role`; legacy HS256 `anon`/`service_role` keys in v1; GoTrue's audit log kept 90 days (§Personal data item 3); master key in the gitignored `.env`, shown once, backed up by the owner; the first test build ships the thin dashboard (§11) and the Studio patch follows; `dash_<ref>` goes through `postgres` for the test phase (§11.6); `pooler` is always `shared` unless S0c fails.

## 11. Open decisions

For you (not guessed):
1. **Lawful basis and roles.** multibase names no Art. 6 basis; each app's owner must record one per app. Is "owner is controller, multibase is the tool" the right split, and is a basis valid once named? (data-rights, a human question)
2. **DPIA.** Is the processing "large scale" for the 10–20 apps, so a DPIA is needed? A later non-EU host would need a transfer mechanism.
3. **Email.** GoTrue sends confirmation and recovery emails; the test phase uses auto-confirm so none leave the PC. Real signup needs an SMTP provider, which becomes a recipient of end-user email addresses and must be listed per app.

4. **Realtime credentials, only if S0c forces it.** If a per-project `rt_<ref>` cannot run Realtime (replication slot, `realtime` schema), the only working option may be giving the Realtime tenant a superuser, which makes that one shared service able to cross projects. Accept that for the test phase, or keep Realtime `dedicated` per project (one more container each, but its superuser stays per project)? Not needed unless S0c fails.
5. **Audit-log retention.** GoTrue's `auth.audit_log_entries` holds IP and email and has no foreign key to users; the design purges entries older than 90 days (my number). Keep 90, or another period? (see §Personal data item 3)

6. **`dash_<ref>` reach.** `dash_<ref>` is granted `postgres`, which in the measured image can signal other sessions (`pg_signal_backend`) and create roles and databases cluster-wide — not a superuser path, but wider than one project. Accept that for the test phase (my default for building), or give `dash_<ref>` a per-project owner role holding copied grants (the §5.5 fallback, more work)?

Technical, decided by the builder or a spike:
- Studio patch vs own thin dashboard — spike S0d; the owner is informed of the result. **First test build ships the thin dashboard** (my call, §10): the Studio patch needs a monorepo build that is a project of its own; the thin dashboard reads the same control-plane API, so the Studio patch can replace it later without changing the control plane.
- Stock role settings: the project roles copy every setting of the stock role they replace (including `authenticator`'s `session_preload_libraries=supautils, safeupdate`); S0b copied only `search_path` and the two timeouts, so P1 completes and tests the rest.
- The `pooler` flag is `shared` for every new project unless S0c shows Supavisor cannot register tenants; the new-project form has no pooler toggle.
- Where Postgres data lives on Windows (Docker volume vs bind mount) — builder's call, affects backup.

## Personal data & external sources

1. Personal data: end-user accounts of the owner's own apps — email, phone (optional), password hash, session/refresh tokens, IP addresses (in `auth.audit_log_entries.ip_address` and `auth.mfa_challenges.ip_address`, and in container logs), the email address inside each audit-log entry's `payload` (`actor_username`), MFA factors, WebAuthn credentials, one-time tokens, OAuth consents, and the files users upload to Storage (objects, filenames, owner id). Per-user `auth.*` tables measured on GoTrue v2.199.0: `audit_log_entries`, `flow_state`, `identities`, `mfa_challenges`, `mfa_factors`, `mfa_recovery_code_sets`, `oauth_authorizations`, `oauth_consents`, `one_time_tokens`, `refresh_tokens`, `scim_users`, `sessions`, `users`, `webauthn_challenges`, `webauthn_credentials`. Whether the shared Realtime, Storage and Supavisor images log request IPs or send telemetry is unverified — their source is not in the local clone; checked in S0c. Purpose: authentication and the app's own function. Lawful basis: **not named by multibase** — the owner is the controller of each app and must name an Art. 6 basis per app in that app's own privacy notice; multibase is a tool and decides none of it (whether that split and any basis are valid goes to a human, §11.1). Stored: in that project's own database (`auth` and `storage` schemas) and its object directory on the owner's PC (location decided by spike S0c). multibase itself stores no end-user data (the registry holds project metadata and encrypted secrets only).
2. Outside recipients: none by default — no analytics, error tracking, email or SMS provider is configured; the test phase uses email auto-confirm, so no email leaves the PC. If an owner later configures SMTP or SMS for an app, that provider becomes a recipient of that app's end-user email or phone and must be listed for that app (outside this design; flagged in §11.3).
3. Retention: until the project or the user is deleted. Project delete: `DROP DATABASE`, tenant removal, container and volume removal, **and the project's Storage objects are purged** (Storage tenant removal plus deletion of its object directory; verified by the §9 lifecycle test). Per-user erasure: GoTrue's admin delete-user endpoint (`DELETE /auth/v1/admin/users/<id>`, project service key) hard-deletes the `auth.users` row by default (a `should_soft_delete` body flag keeps the row instead — supabase/auth v2.199.0 `internal/api/admin.go`, `api.go`); the v2.199.0 migrations give `auth.identities` and `auth.sessions` an `ON DELETE CASCADE` foreign key to `auth.users` and `auth.refresh_tokens` one to `auth.sessions` (`refresh_tokens.user_id` is a plain `varchar` with no foreign key), so those three tables cascade. Measured on the running v2.199.0 schema: the foreign keys to `auth.users` that cascade are `identities`, `sessions`, `mfa_factors`, `mfa_recovery_code_sets`, `oauth_authorizations`, `oauth_consents`, `one_time_tokens`, `webauthn_challenges`, `webauthn_credentials`; `scim_users` is `SET NULL` (it keeps a row); **`audit_log_entries` and `flow_state` have no foreign key** and hold the user's IP and email (audit log: `ip_address`, `payload.actor_username`). So the §5.3 erasure routine deletes those rows itself by `actor_id` / `user_id`, and the control plane purges `audit_log_entries` older than 90 days (§11.5). That user's Storage objects are not removed by GoTrue: the §5.3 routine deletes them first through the project's Storage tenant (by `owner_id`), and the §9 test checks the result. IP addresses in auth log lines live in the container logs, capped by Docker's json-file `max-size`/`max-file` (Docker's own default is unlimited, `max-file` 1; the design sets 3 × 10 MB per container at scaffolding). multibase makes no backups (non-goal); any volume snapshot the owner takes is the owner's responsibility.
4. External data sources: none — container images and upstream Supabase source (Apache-2.0) are software dependencies, not data sources.
5. Promises to users: none — no legal notice, privacy policy or UI copy ships with multibase.
6. Location: the test phase runs on the owner's PC in France (EU); the end users' locations are the owner's apps' business and not stated here; a later non-EU host needs its own entry.

## Pipeline

- **Authoring:** dialogue with the owner in the main session (brainstorming); the doc was rewritten after each gate round.
- **context7 verification:** `context7: unavailable — OAuth not completed (mcp__plugin_context7_context7__authenticate pending); verified via fallback: T1 local clone of supabase/supabase and the running containers (public.ecr.aws/supabase/postgres:17.12.0.006, gotrue v2.199.0, postgrest v14.18, storage-api v1.96.0, realtime v2.181.0); T2 PostgreSQL 17 and Docker docs; T3 PostgREST v14.18, supabase/auth v2.199.0 source.` Passes ran on the first draft, after gate run 1, after gate run 2's fix round (three passes, each over what changed). Unverified, marked in the doc: the edge-runtime image's tenant behaviour (§5.2); whether the shared Realtime, Storage and Supavisor images log request IPs or send telemetry (§Personal data item 1). The §5.5 Realtime row, the Storage tenant results and the §9 isolation results are measurements made by the author on 2026-12-11 and were not re-run by a fresh-context pass.
- **Design gate:** run 1 FAIL (11 gating findings, all fixed); **run 2 FAIL** (re-gate, all six lenses; convention, mock and version CLEAN; schema ISSUES — 1 BLOCKER, 3 RISK; RLS ISSUES — 5 BLOCKER, 1 RISK; data-rights ISSUES — 2 RISK). The two-run bound was reached with no run 3: the peer round was not run for run 2, and the survivors were fixed in this doc by the author and **not re-gated**. Fixes: shared-service and meta roles named (§5.5 table), stock login roles `NOLOGIN` and `template1` CONNECT revoked, `fn_<ref>` limited to `service_role`, dedicated-container roles/networks/reconcile, `pooler` flag, master-key persistence and refusal, `updated_at` writer, reconcile guard, role invariant added to S0b exit and §9, per-user erasure routine covering Storage objects, `auth.audit_log_entries` and `auth.flow_state`. **Not graded by any seat after the fix:** the §5.5 role table, the per-user erasure routine, and the §11.4–11.6 questions.
- **Spikes done:** S0a (template DB), S0b (two GoTrue + PostgREST projects, isolation), S0c Storage; S0c Realtime partly; S0c Supavisor and S0d open.
- **Open decisions outstanding:** §11.1 lawful basis / roles; §11.2 DPIA; §11.3 SMTP provider; §11.4 Realtime credentials (only if S0c forces it); §11.5 audit-log retention; §11.6 `dash_<ref>` reach. §10 lists the author's calls awaiting a veto.

<!-- context7-verified: 136f5fa1806fe1cc -->
