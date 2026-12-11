# multibase

Many isolated Supabase projects on one Postgres, with shared Storage (and optionally Realtime) and a small dashboard.
Design: `docs/superpowers/specs/2026-12-11-multibase-design.md`.

## Quick start (Windows 11, Docker Desktop, Git Bash or PowerShell)

1. `node scripts/init-env.mjs` writes `.env` (gitignored, never overwritten) and prints the dashboard login **once**. Add `--realtime` to also run the shared Realtime service; it then also holds a random `REALTIME_DB_ENC_KEY` (16 characters, Realtime's AES-128 key for the tenant database passwords it stores). Realtime refuses to start without it, there is no default.
2. Back up `MULTIBASE_MASTER_KEY` from `.env`: without it every project's stored secrets are unreadable.
3. `docker compose up -d --build` starts `db`, `caddy`, `controlplane`, `storage` (and `realtime`). First start builds the template database; allow a minute.
4. Open `http://studio.localhost` and log in with the printed username and password. Lost the dashboard password? Run `node scripts/set-dashboard-password.mjs` (new random password shown once; `DASHBOARD_PASSWORD=<yours>` sets your own; `--dry-run` changes nothing).
5. Each project is served at `http://<ref>.localhost` (`/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`); its keys are at `GET /api/projects/<ref>/keys`.
6. `node scripts/test-e2e.mjs` runs the end-to-end suite (45 s measured; creates and deletes its own projects). Set `DASHBOARD_PASSWORD` to also test the dashboard login path.
7. Stop with `docker compose down` (data is kept in volumes); `docker compose down -v` deletes everything.

## Upgrading an existing install (made before `REALTIME_DB_ENC_KEY`)

Those installs ran Realtime on its public stock encryption key. Run `node scripts/rotate-realtime-key.mjs` once (after pulling): it appends a random key to `.env` only if none is there, rebuilds the control plane, recreates Realtime, and has the control plane re-register every `realtime=shared` project's tenant so the stored settings are re-encrypted. Safe to run twice; `--dry-run` changes nothing; it prints no secret.
Until it has run, `docker compose` works but the `realtime` container exits with a message. Do not change the key by hand afterwards without running the script again (the old tenant settings become unreadable).

## API (behind Caddy basic auth at `studio.localhost/api/*`; bearer token injected by Caddy)

`POST /api/projects` `{name, realtime, storage, functions}` returns 202 and runs the create sequence in the background; poll `GET /api/projects/:ref` until `ACTIVE`.
Also `GET /api/projects`, `DELETE /api/projects/:ref`, `POST /api/projects/:ref/pause|resume`, `GET /api/projects/:ref/health|keys`, `DELETE /api/projects/:ref/users/:userId` (per-user erasure), `POST /api/realtime/reregister` (used by `rotate-realtime-key.mjs`).
Service flags are returned as the registry values (`off` / `shared`); errors are `{error: "<message>", code}`.

## Layout

| Path | What |
|---|---|
| `compose.yaml`, `caddy/Caddyfile` | the stack; Caddy's admin API is a unix socket on a volume shared only with the control plane |
| `controlplane/` | TypeScript (Node 22, Fastify, `pg`), unit tests with vitest: `cd controlplane && npm ci && npm test` |
| `db/` | SQL the control plane runs at start: template recipe, role hardening, registry table |
| `scripts/` | `init-env.mjs`, `set-dashboard-password.mjs`, `rotate-realtime-key.mjs`, `test-e2e.mjs` |
| `ui/` | static dashboard, served by the control plane behind Caddy |

## Measured vs not

Measured on the owner's PC (2026-12-11), by `scripts/test-e2e.mjs` and 32 unit tests: identity and data isolation between two projects, the role invariant (no SET/USAGE path to a superuser or another project's roles; only expected LOGIN roles), no superuser password in any project container, `multibase-apps` cannot reach the control plane, Storage admin or Caddy admin, Storage tenant isolation, Realtime broadcast and Postgres Changes per tenant (when enabled), pause 503 / resume, delete leaves nothing, per-user erasure, a control-plane kill in the middle of create ends clean. Idle memory of one project (auth + rest) was 11.6 MiB + 12.2 MiB with a 128 MiB limit each, and shared Realtime 263 MiB, Storage 105 MiB, db 196 MiB, control plane 32 MiB, Caddy 15 MiB.

Not measured or not built: 10 and 20 project scale (P4), behaviour under load, Windows reboot recovery, Supavisor (pooler is always `off`), Edge Functions (`functions: true` is refused with 422), imgproxy / image transformation, CORS rules for browser apps on other origins, the Studio patch series (P3), the `dash_<ref>` role, backups.
