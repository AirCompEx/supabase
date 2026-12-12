# multibase

Many isolated Supabase projects on one Postgres, with shared Storage (+ image transformation), Supavisor pooler and (optionally) Realtime, per-project Edge Functions and a small dashboard.
Design: `docs/superpowers/specs/2026-12-11-multibase-design.md`. Measurements: `docs/measurements.md`.

## Quick start (Windows 11, Docker Desktop, Git Bash or PowerShell)

1. `node scripts/init-env.mjs` writes `.env` (gitignored) and prints the dashboard login **once**. On an existing `.env` it only appends keys added by newer releases (Supavisor secrets, `PG_META_CRYPTO_KEY`), never touching existing values (`node scripts/upgrade-env.mjs` does the same without the rest of the script). Add `--realtime` on a first run to also run the shared Realtime service; it then also holds a random `REALTIME_DB_ENC_KEY` (16 characters, Realtime's AES-128 key for the tenant database passwords it stores). Realtime refuses to start without it, there is no default.
2. Back up `MULTIBASE_MASTER_KEY` from `.env`: without it every project's stored secrets are unreadable.
3. `docker compose up -d --build` starts `db`, `caddy`, `controlplane`, `storage`, `imgproxy`, `supavisor`, `meta`, `studio` (and `realtime`). First start builds the template database and the Studio image (about 3 minutes cold); allow a minute after that.
4. Open `http://studio.localhost` and log in with the printed username and password: this is **Supabase Studio**, patched for many projects (`studio/README.md`): project list, New project (Realtime / Storage / Edge Functions toggles), and per project the home page with API URL and service health, Table and SQL editors, Auth users, Storage, Database and Realtime pages. The thin dashboard that predates it is still at `http://studio.localhost/ui/`. Lost the dashboard password? Run `node scripts/set-dashboard-password.mjs` (new random password shown once; `DASHBOARD_PASSWORD=<yours>` sets your own; `--dry-run` changes nothing).
5. Each project is served at `http://<ref>.localhost` (`/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`, `/functions/v1`); its keys and database connection string are at `GET /api/projects/<ref>/keys`.
6. `node scripts/test-e2e.mjs` runs the end-to-end suite (about 4 minutes; creates and deletes its own projects). Set `DASHBOARD_PASSWORD` to also test the dashboard login path. `--recovery` adds the destructive restart test (compose down/up, then `docker restart` of every multibase container).
7. `node scripts/load-check.mjs` runs the basic load check (2 temporary projects). Stop with `docker compose down` (data is kept in volumes); `docker compose down -v` deletes the compose volumes but NOT the per-project containers (`auth-`/`rest-`/`functions-<ref>` are created through the Docker API, not compose services, and keep running). To remove everything use `node scripts/teardown.mjs` (dry run: lists them) then `node scripts/teardown.mjs --yes` (removes the project containers, runs `docker compose down -v`, verifies none remain). It touches only this installation's containers: those labelled `multibase.install=<compose project>` and, for containers made before that label existed, those attached to this stack's `multibase-apps` network; other installations' containers on the same Docker daemon are listed as skipped.

## Upgrading an existing install

- **To the Studio release** (adds `meta` + `studio`, the `dash_<ref>` role, `PG_META_CRYPTO_KEY`): `node scripts/upgrade-env.mjs && docker compose up -d --build`. The script appends only the keys `.env` lacks (today `PG_META_CRYPTO_KEY`, and the `SUPAVISOR_*` keys on an older install), never changes an existing value, prints key names only, is safe to run twice, and `--dry-run` changes nothing. On start the control plane gives every existing project (also paused ones) a `dash_<ref>` role with its own random password (kept in the encrypted `secrets`), and recreates `functions-<ref>` containers whose router differs from the shipped one. Existing projects' data is untouched; Studio's first build takes about 3 minutes.

- Made before `REALTIME_DB_ENC_KEY` (a ONE-TIME MIGRATION; with a key already in `.env` the script keeps it, `--rotate` replaces it with a fresh one): run `node scripts/rotate-realtime-key.mjs` once (it appends a random key to `.env` only if none is there, rebuilds the control plane, recreates Realtime, and has the control plane re-register every `realtime=shared` project's tenant). Safe to run twice; `--dry-run` changes nothing; it prints no secret. Do not change the key by hand afterwards without running the script again.
- Made before the pooler / functions release: `node scripts/init-env.mjs` (adds the four `SUPAVISOR_*` keys), then `docker compose up -d --build`. On start the control plane gives every existing ACTIVE/PAUSED project `pooler=shared` (its `pool_<ref>` role and tenant), turns image transformation on for existing Storage tenants, and recreates `auth-`/`rest-` containers whose definition changed (label `multibase.spec`; one short restart per project, data is untouched).

## API (behind Caddy basic auth at `studio.localhost/api/projects*` and `/api/realtime/*`; bearer token injected by Caddy)

State-changing requests on `studio.localhost` (any path) must come from that origin: a browser request with `Sec-Fetch-Site: cross-site|same-site`, or a foreign `Origin` when that header is missing, gets 403 before the login. curl and scripts send neither header and are unaffected.

- `POST /api/projects` `{name, realtime, storage, functions}` returns 202 and runs the create sequence in the background; poll `GET /api/projects/:ref` until `ACTIVE`. `functions: true` gives the project an Edge Functions container.
- `GET /api/projects`, `DELETE /api/projects/:ref`, `POST /api/projects/:ref/pause|resume`, `GET /api/projects/:ref/health`, `DELETE /api/projects/:ref/users/:userId` (per-user erasure), `POST /api/realtime/reregister` (used by `rotate-realtime-key.mjs`).
- `GET /api/projects/:ref/keys` returns `anon_key`, `service_role_key`, `jwt_secret` and `db_connection_string` (pooler login, below).
- `GET /api/projects/:ref/connection` returns `{connection_string}` for Studio's `dash_<ref>` role (`postgresql://dash_<ref>:<pw>@db:5432/app_<ref>`, reachable on the control network only); 404 unknown project, 409 unless ACTIVE. Studio asks for it on every database call and never stores it.
- Edge Functions (project must have `functions: true`): `PUT /api/projects/:ref/functions/:name` (body = the TypeScript source, content-type `text/plain`), `GET /api/projects/:ref/functions`, `DELETE /api/projects/:ref/functions/:name`.
- Health (`/health`) lists `database, auth, rest, realtime, storage, functions, pooler`; `pooler` is a real query through Supavisor as the project's own role. Service flags are the registry values (`off` / `shared` / `dedicated`); errors are `{error: "<message>", code}`.

## Database access through the pooler (Supavisor, shared)

- One Supavisor, one tenant per project (`external_id` = ref, created by the control plane, removed on pause/delete). Transaction mode on **`127.0.0.1:6543` only**; Supavisor's admin API (`:4000`) is not published and not on `multibase-apps`.
- Connection string (from `keys`): `postgres://pool_<ref>.<ref>:<password>@127.0.0.1:6543/app_<ref>`. The user is `<role>.<ref>` (the part after the dot selects the tenant), the database is `app_<ref>`.
- **The owner's apps log in as `pool_<ref>`**: a per-project role (member of `service_role` only, so it bypasses RLS like the service key; may create objects in `public`; default privileges mirror stock Supabase so PostgREST sees what it creates). Its password is random, stored encrypted in the registry, exposed only by `keys`.
- Isolation, tested: `pool_A` through A's tenant on `app_B` and through B's tenant on `app_B` are refused by Postgres (`CONNECT` is granted per project database); `pool_A` is not a superuser and has no path to `postgres`. Supavisor connects to the database named by the client as the same role, so tenant choice is not a security boundary; Postgres' per-database `CONNECT` is.
- From a container, `host.docker.internal:6543` works on Docker Desktop. A project is not reachable through the pooler while paused.
- Session-mode / prepared statements: transaction mode does not support session state or named prepared statements across transactions; use the direct roles via `docker exec` for migrations that need them, or disable prepared statements in the driver.

## Edge Functions (per project)

- `functions-<ref>`: `edge-runtime` v1.79.1 on `multibase-apps`, 512 MiB limit, DB role `fn_<ref>` (member of `service_role` only, `SUPABASE_DB_URL`), the project's own `JWT_SECRET`, `SUPABASE_URL=http://<ref>.localhost` (reachable from inside via a host-gateway entry), anon and service keys in env. Source lives in the `functions-data` volume, one sub-directory per project mounted read-only into only that project's container.
- Routed at `http://<ref>.localhost/functions/v1/<name>`. The router (`functions/main/index.ts`) requires a JWT signed with that project's secret (`apikey` or `Authorization: Bearer`); another project's key gets 401. A fresh worker serves every request, so a redeploy is live at once.
- Imports from `npm:` / `jsr:` need network access from the container (not used by the tested hello function).

## CORS (browser apps on other origins)

- Policy: **`Access-Control-Allow-Origin: *`, no credentials**, set once by Caddy for every path of a project (auth, rest, storage, functions, realtime HTTP) and replacing whatever the upstream sent, so there is never a doubled header and a function's own `*`/origin header is overridden. Preflights are answered by Caddy (204) and echo the requested headers (`apikey`, `authorization`, `x-client-info`, `content-profile`, `accept-profile`, `prefer`, `range`, `x-upsert`, tus headers, ...), methods `GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`, max-age 1 day. Error responses carry the headers too, so browsers can read them.
- Why `*` and not reflect-origin: apps authenticate with `Authorization`/`apikey` headers, never cookies, so reflecting the origin adds nothing and cookie-based cross-origin sessions are deliberately unsupported. Realtime's WebSocket upgrade accepts a foreign `Origin`.

## Limits

| Limit | Value |
|---|---|
| Postgres `max_connections` | 300 (10 reserved for superusers) |
| Per-project session caps (role `CONNECTION LIMIT`) | auth 8, pgrst 10, stor 10, rt 12, fn 4, pool 10 |
| Pool sizes | GoTrue 6 (idle 2), PostgREST 5, Supavisor 8 per project (+2 manager), 200 clients per tenant |
| Memory limits | auth, rest 128 MiB each; functions 512 MiB |
| Functions source | 512 KiB per function |

## Recovery

- Per-project containers have `restart: unless-stopped`; Caddy routes are re-pushed by the control plane within about 3 s of Caddy answering (and at once at control-plane start). Measured: after `docker compose down` + `up -d` every project answers in 11.5 s and is fully healthy in 15 s; after a `docker restart` of all 15 containers at once, 4.7 s / 7 s (see `docs/measurements.md`).
- A real Windows reboot cannot be tested from here. Owner check, 3 steps: (1) make sure Docker Desktop starts at login (Settings > General); (2) reboot, wait for Docker Desktop to say "running", then `docker ps` should list `multibase-*` and the per-project containers without any `docker compose` call (all are `restart: unless-stopped`); (3) `node scripts/test-e2e.mjs` or open `http://<ref>.localhost/rest/v1/` for the demo project: it must answer within about a minute, with no manual step.

## Layout

| Path | What |
|---|---|
| `compose.yaml`, `caddy/Caddyfile` | the stack; Caddy's admin API is a unix socket on a volume shared only with the control plane |
| `controlplane/` | TypeScript (Node 22, Fastify, `pg`), unit tests with vitest: `cd controlplane && npm ci && npm test` |
| `functions/main/` | the Edge Functions router copied into every functions project |
| `db/` | SQL the control plane runs at start: template recipe, role hardening, registry table |
| `scripts/` | `init-env.mjs`, `upgrade-env.mjs`, `set-dashboard-password.mjs`, `rotate-realtime-key.mjs`, `test-e2e.mjs`, `load-check.mjs` |
| `studio/` | the patched Supabase Studio (pinned upstream commit + patches + overlay + Dockerfile), see `studio/README.md` |
| `ui/` | the earlier thin dashboard, served by the control plane at `studio.localhost/ui/` |

## Measured vs not

Measured on the owner's PC (2026-12-11/12), by `scripts/test-e2e.mjs` (24 checks) and 39 unit tests: identity and data isolation between two projects, the role invariant (no SET/USAGE path to a superuser or another project's roles; only expected LOGIN roles), no superuser password in any project container, `multibase-apps` cannot reach the control plane, Storage admin or Caddy admin, Storage tenant isolation, SQL through the pooler for two projects and A's pooler credentials refused on B, Edge Functions deploy/call/redeploy/delete with wrong-project and missing keys refused, image resize per tenant and no cross-tenant read, CORS preflight and actual requests on every service, Realtime broadcast and Postgres Changes per tenant (when enabled), pause 503 / resume (pooler tenant and functions container included), delete leaves nothing, per-user erasure, a control-plane kill in the middle of create ends clean, compose down/up and restart of every container recover unattended, and the load check (`docs/measurements.md`).

Studio (P3): the `dash_<ref>` role invariant, the `/connection` route, the check-and-set lifecycle calls, the Caddy CSRF rule and the Studio-vs-control-plane project list are in `scripts/test-e2e.mjs`; the Studio pages themselves were driven in a browser (list, create, home and health, Table and SQL editors, Auth users, Storage, Database, Realtime inspector, pause/resume, delete), see `studio/README.md` for what is not wired (Edge Functions page, logs, backups).

Not measured or not built: 10 and 20 project scale (P4, skipped by the owner), a real Windows reboot, backups, a read-only `dash_ro_<ref>` role, `npm:`/`jsr:` imports inside functions, behaviour with many more than 2 busy projects at once.

## Operations notes (2026-12-12 review round)

- **Secrets are bound to their project.** `projects.secrets` blobs are AES-GCM with associated data (`multibase-secrets/v2` + the project ref): a blob copied into another project's row fails to decrypt. **An older control plane image cannot read v2 blobs**: roll back the image only together with a registry backup taken before the upgrade. **A registry-only restore is unsafe by itself**: projects created after that backup are no longer in the registry, so their databases look like orphans. Orphan databases, Storage tenants and function sources are therefore only removed when `MULTIBASE_RECONCILE_PRUNE=1` is set (see below); leave it unset while restoring.
- **Backups are the owner's job (not built).** A consistent restore needs all of these from the same moment: the whole Postgres cluster (the `db-data` and `db-config` volumes: every project database, the roles and the `multibase` registry), the `storage-data` volume (object files), the `functions-data` volume (function sources), `studio-snippets`, and `.env` (it holds `MULTIBASE_MASTER_KEY`; without it the registry's encrypted secrets are unreadable). Stop the stack first (`docker compose stop`), snapshot the volumes together, start again. A restore test has not been run.
- **One-time flag `MULTIBASE_MIGRATE_LEGACY_SECRETS=1` (upgrade from a release that sealed secrets without the project binding).** Older (v1) blobs are read only when this flag is set; by default the control plane **refuses to start** if the registry holds any v1 blob (the message names the refs and the flag, never secret content), because a registry writer could otherwise plant an old blob in another project's row and have it re-sealed under that ref. To upgrade: put `MULTIBASE_MIGRATE_LEGACY_SECRETS=1` in `.env` (compose passes it through; unset by default), `docker compose up -d --build controlplane`, wait for the log line `re-sealed N project secret blob(s)`, then remove the flag from `.env` and `docker compose up -d controlplane` (the log says when it can be removed). With the flag set, the migration runs (idempotent, under each project's lock, compare-and-set) and v1 is refused again afterwards. A registry already migrated needs no flag.
- **Stuck lifecycle rows.** A project left in PAUSING/RESUMING for more than `MULTIBASE_STUCK_MINUTES` (default 2) is finished by a periodic task re-running its sequence; a failed undo keeps the transitional status instead of claiming a stable one.
- **Studio runs as the unprivileged `node` user.** A `studio-snippets` volume created by an earlier release is root-owned: `docker run --rm --user root -v multibase_studio-snippets:/snippets --entrypoint chown multibase-studio:local -R 1000:1000 /snippets` once, or SQL snippets cannot be saved. The base image `node:26-slim` is not pinned by digest (no digest is readable offline here; pin it when you next build with network).
- **`postgres` is stripped of cluster-wide powers** (`db/hardening.sql`, applied at every start): no `pg_signal_backend`, no CREATEDB / CREATEROLE / REPLICATION. Every project's `dash_<ref>` can `SET ROLE postgres`, so those powers would have been the project owner's over every other project. The same file revokes `pg_monitor` (-> `pg_read_all_stats`: project A's dashboard could read the query text of project B's sessions in `pg_stat_activity`), `pg_create_subscription`, and the ADMIN OPTION `postgres` held on `anon`, `authenticated`, `service_role`, `authenticator` and `supabase_privileged_role`. `pg_read_all_data` is revoked from `postgres` outright: it is SELECT on every relation the session can see, and the shared catalogs are visible from every database, so through `dash_<ref>` it read `pg_authid` (every other project's role password verifiers). What Studio's table editor needs is granted to `dash_<ref>` alone, inside its own database (`USAGE` on `public`/`auth`/`storage`/`extensions`/`realtime`, `SELECT` on their tables and sequences, plus default privileges for what the services create later; `roles.ts` `dashReadStatements`, applied by `ensureDatabase` for new and existing projects). Every `REVOKE` in the file carries `CASCADE`, so a grant `postgres` once made onward cannot make the bootstrap fail. What stays: membership of `anon`, `authenticated`, `service_role`, `authenticator` and `supabase_privileged_role`. At every start the control plane logs a `[SECURITY WARNING]` (it does not stop) if `postgres` is a member of anything else or holds an ADMIN OPTION. Studio still lists the sessions of roles its `dash_<ref>` is a member of.
- **Orphans.** `MULTIBASE_RECONCILE_PRUNE=1` is required to remove an orphan's *data* (database, roles, Storage tenant, function source), also when the registry is not empty. Without it the control plane removes only the orphan's containers and route and logs `[ORPHAN] <ref> ...` once per run. Orphan Storage objects cannot be purged either way (the credentials died with the registry row).
- **Startup reconcile retries** (5 s, 15 s, 60 s, then every 60 s) until one run succeeds; the API is served meanwhile. A failed create now purges Storage objects best effort before dropping the project (`[LOUD]` in the log if it cannot).
- **User erasure** (`DELETE /api/projects/:ref/users/:userId`): the id is lower-cased, the project state is re-checked inside the lifecycle lock, Storage objects are purged before and after the GoTrue delete (it fails if any remain), and rows of tables that `SET NULL` their `user_id` on user delete (`auth.scim_users`) are removed first. A still-valid JWT of the erased user can upload again until it expires.
- **`.env` writes are atomic** (temp file in the same directory, then rename; line endings and mode kept). `rotate-realtime-key.mjs --rotate` refuses to run unless `REALTIME_ENABLED=1`. The new-project form defaults Realtime off.
- **Studio patch 0005** makes Invite / Magic link / OTP / Recover use the selected project's GoTrue (they still need SMTP or SMS configured in that project). The 90-day audit purge covers every project row; a missing database is logged, not an error. `httpCall` has a wall-clock deadline as well as an inactivity timeout.
- `node scripts/test-e2e.mjs --require-full` exits non-zero if any check was skipped (no `DASHBOARD_PASSWORD`, Realtime off, no `--recovery`); the summary always reports passed / failed / skipped apart.

## Reviewed and accepted (not changed, on purpose)

| Item | Why it stays |
|---|---|
| Realtime's `rt_<ref>` role has the REPLICATION attribute | Measured: the image's `pg_hba.conf` has no `replication` rule, so physical replication is refused; Realtime needs logical replication for Postgres Changes. |
| The CSRF rule lets requests with neither `Sec-Fetch-Site` nor `Origin` through | Every supported browser sends `Sec-Fetch-Site`; only curl and the e2e send neither, and they still meet the login. |
| The Studio settings route returns the service key and JWT secret | The dashboard has a single owner behind basic auth, as stock self-hosted Studio. |
| No gateway rate limit on function invocations | Future work; the per-container memory limit and the router's JWT check bound the damage for now. |
| Read-only mode in Studio is a convenience, not a boundary | The SQL text can switch it off; the boundary is the per-project role `dash_<ref>`. |
| Realtime connects to the cluster as `supabase_admin` (compose.yaml, `DB_USER`), although only the control plane should hold that password | Probed 2026-12-12: the pinned image (v2.181.0) starts and runs its migrations as an ordinary role that owns its database and `_realtime` schema, so a restricted role is feasible, but moving the shared Realtime to it needs a bootstrap change and a live test with tenants, which this round did not do. Consequence until then: a compromised shared Realtime container exposes the cluster superuser. |
| No dedicated Realtime/Storage fallback when shared registration fails | Not built: a failed shared registration fails project creation (status FAILED, rolled back) and can be retried. |
| Project database names and role names stay visible to every project's roles (`pg_database`, `pg_roles`, `pg_auth_members`) | Measured, see `docs/measurements.md`: `CONNECT` is revoked, so no data is reachable, but the shared catalogs list the other projects' random refs and role names. Hiding them needs a cluster per project. Refs are random and are not secrets. |
| Other projects' `pg_stat_statements` counters are readable by PUBLIC, and a project role can reset them | Stock behaviour of the image; counters only, no query text of other sessions (that needs `pg_read_all_stats`, revoked). |
| The stock `pgbouncer` role keeps `CONNECT` on the project databases | Open decision for the owner (the control plane's own pooler tenants do not use it). |
| Pause removes the project's Supavisor tenant (Storage objects and Realtime registration are kept) | A paused project must not be reachable through the pooler; resume registers it again. If Supavisor's admin API is down at that moment the tenant removal waits for the periodic repair. |
| Delete does not wait for Realtime or Supavisor when their admin endpoint is down | The project's database and registry row go; the orphan tenant is swept at the next control-plane start (`reconcile`). |
| Functions reach their own project through `<ref>.localhost` mapped to Docker's `host-gateway` | Measured on Docker Desktop only. On a Linux Docker Engine `host-gateway` is the bridge address and Caddy listens on `127.0.0.1` and `::1` only, so a function's fetch of its own `SUPABASE_URL` is expected to be refused there: treat it as a known gap until it is run on Linux (fix direction: map the project host to Caddy's address on `multibase-apps`). |
