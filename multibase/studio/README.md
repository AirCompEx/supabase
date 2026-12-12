# multibase Studio

The real Supabase Studio, patched to run many projects (self-hosted mode; no closed platform API needed).
Spec: `docs/superpowers/specs/2026-12-11-multibase-design.md` section 6.

| What | Where |
|---|---|
| Pinned upstream | `UPSTREAM_SHA` = `9778232496f9f96133d56b914eaa6ce0616fe955` (supabase/supabase, 2026-12-11; Studio is TanStack Start + Vite + Nitro) |
| Patches to upstream files | `patches/0001..0005` (`git apply`, in file-name order by the Dockerfile) |
| New files (no merge conflicts) | `overlay/` (copied over the tree) |
| Image | `Dockerfile` (fetches the pinned commit, applies both, then builds with upstream's own stages) |
| Compose + Caddy | merged into `../compose.yaml` (`meta`, `studio`) and `../caddy/Caddyfile`; `compose.studio.yaml` is the historical snippet |
| Mock control plane + mock gateway | `dev/mock-controlplane.mjs` |
| Regenerate patches/overlay | `scripts/export-from-worktree.sh <patched-upstream-worktree>` |

Build: `docker build -t mb-studio:dev studio/` (measured on the owner's PC: 2m46s cold for upstream, about 1 minute with warm layers; image 1.46 GB).

## How it works

Studio switches to multi-project mode when `CONTROLPLANE_URL` is set (without it every patched path behaves like upstream).

- `createApiHandlers` (patch 0001) loads the project and its keys from the control plane for any route with a `$ref` param, and runs the handler inside an `AsyncLocalStorage` context. An unknown ref answers 404.
- pg-meta: `executeQuery` asks the control plane for the project's `dash_<ref>` connection string on every call, encrypts it with `PG_META_CRYPTO_KEY` and sends it in `x-connection-encrypted`. One shared meta serves all projects. Studio never stores the credential.
- Auth users, Storage, `api/rest`, `api/graphql`: use the project's service key and reach the project through the gateway (`MULTIBASE_GATEWAY_URL`, Caddy) with `Host: <ref>.<domain>` (node:http, because `fetch` ignores a Host header).
- Invite user, send magic link, send OTP and send password recovery (`auth-senders.ts`, patch 0005) call the selected project's GoTrue the same way, with its service key (server side only). Upstream sent them to `SUPABASE_URL` with `SUPABASE_SERVICE_KEY`, which a multi-project stack does not set. GoTrue still needs SMTP (or SMS) configured in the project to deliver anything.
- Project list/detail/settings/databases/postgrest config answer from the control plane (patch 0002); the control plane lifecycle maps to Studio's statuses (`ACTIVE` to `ACTIVE_HEALTHY`, `PAUSED` to `INACTIVE`, creating/resuming to `COMING_UP`, `FAILED` to `INIT_FAILED`).
- New pages (overlay): `/projects` (search, sort, grid/list, status, services), `/projects/new` (name + Realtime / Storage / Edge Functions toggles), and the project home (API URL + Copy, status, service-health popover, pause/resume/delete). `/` and the logo go to `/projects` (patch 0003).
- New API routes (overlay): `/api/multibase/projects[/<ref>[/health|pause|resume]]`. State-changing routes refuse cross-site requests (`Sec-Fetch-Site` / `Origin`), validate with the same zod schema the form uses, and rely on the gateway's basic auth, since Studio has no login.

## Control plane contract used

Existing: `GET/POST /api/projects`, `GET/DELETE /api/projects/:ref`, `POST .../pause|resume`, `GET .../health`, `GET .../keys`.
Added with the integration (the control plane implements them, the mock mirrors them):

| Endpoint | Returns |
|---|---|
| `GET /api/projects/:ref/connection` | `{ "connection_string": "postgresql://dash_<ref>:<url-encoded password>@db:5432/app_<ref>" }`, minted per call from `secrets`; 404 unknown ref, 409 unless the project is `ACTIVE`, 503 while the role has no password yet |
| `GET /api/projects/:ref/keys` | `jwt_secret` next to `anon_key` and `service_role_key` |

`dash_<ref>` (control plane, spec 5.5): LOGIN, member of `postgres` (INHERIT, SET), `postgres`'s role-level settings copied, `CONNECT` on its own `app_<ref>` only, 15 sessions max. The stock image gives `postgres` only USAGE on `public`, so the control plane also grants `dash_<ref>` `CREATE` on `public` and the stock default privileges (tables it creates are visible to `anon`/`authenticated`/`service_role`, still behind RLS). A paused project has no dashboard database tools: `/connection` answers 409 until it is resumed.

## Environment (studio container)

`CONTROLPLANE_URL`, `CONTROLPLANE_TOKEN`, `PG_META_CRYPTO_KEY` (same value as the meta container's `CRYPTO_KEY`), `STUDIO_PG_META_URL`, `MULTIBASE_GATEWAY_URL`, `MULTIBASE_DOMAIN`, `SUPABASE_PUBLIC_URL`. Set `SNIPPETS_MANAGEMENT_FOLDER` (and mount a volume there) to keep SQL snippets.

## Known limits (v1)

- SQL snippets are one folder for all projects (upstream stores them in a single directory); not per project.
- `readOnly` pg-meta callers (AI assistant, MCP) get a session defaulting to read-only transactions, not a separate role. Read-only is a convenience, the boundary is the per-project role: the SQL text can switch the default off, and `dash_<ref>` has full access to its own database (the owner has the SQL editor anyway). A stricter read-only role would be a separate `dash_ro_<ref>` role, not built.
- Edge Functions (the page shows the stock self-hosted hint, not the project's functions: deploy through the control plane API), logs/analytics, branching, billing, usage and Database > Backups ("Failed to retrieve scheduled backups": multibase has no backups) are not wired. The Realtime inspector works (it joins the project's own Realtime tenant).
- AI routes (`/api/ai/code/complete`, `/api/ai/sql/generate-v4`) take the project from `body.projectRef` (validated: 10 lowercase letters, known to the control plane, else 400/404) and run inside its context (patch 0004, overlay `multibase/ai-project.ts`). `/api/mcp` has no ref contract and answers 501 "MCP project selection is not supported in multibase mode". Type generation (`/api/v1/projects/<ref>/types/typescript`) builds pg-meta's connection from the validated project and overrides any caller-supplied `x-connection-encrypted`.
- Stock Studio runs SQL on any POST to `/api/platform/pg-meta/<ref>/query` with no CSRF check (upstream behaviour), and a browser re-sends the cached Basic credentials cross-site. `caddy/Caddyfile` therefore refuses EVERY non-GET/HEAD/OPTIONS request on `studio.<domain>` with 403 when `Sec-Fetch-Site` is `cross-site` or `same-site`, or when that header is absent and `Origin` is not this host (checked before the login, so `scripts/test-e2e.mjs` tests it without the password). Requests with neither header (curl, scripts) pass on to the login. The overlay routes keep their own `rejectCrossSite` as a second layer. Studio on a published test port bypasses Caddy: do not publish it.
- A paused project keeps its database, but the control plane serves `/connection` for ACTIVE projects only, so the dashboard's database tools are off while paused (the project home says so); the API answers 503.

## Updating Studio

1. Check out the new upstream commit as a worktree, `git apply --3way studio/patches/*.patch`, resolve, copy `studio/overlay` over it.
2. Rebuild, run the dev flow below, then `scripts/export-from-worktree.sh <worktree>` and put the new commit in `studio/UPSTREAM_SHA` and in the Dockerfile's `ARG UPSTREAM_SHA` default.

## Dev flow without the stack

```
docker network create mbtest-net
docker run -d --name mbtest-db   --network mbtest-net -e POSTGRES_PASSWORD=mockpassword public.ecr.aws/supabase/postgres:17.12.0.006
docker run -d --name mbtest-meta --network mbtest-net -e PG_META_PORT=8080 -e CRYPTO_KEY=mocksharedcryptokey public.ecr.aws/supabase/postgres-meta:v0.100.0
MOCK_DB_CONTAINER=mbtest-db node studio/dev/mock-controlplane.mjs &
docker run -d --name mbtest-studio --network mbtest-net -p 127.0.0.1:3998:3000 --add-host host.docker.internal:host-gateway \
  -e CONTROLPLANE_URL=http://host.docker.internal:8099 -e CONTROLPLANE_TOKEN=mock-token \
  -e PG_META_CRYPTO_KEY=mocksharedcryptokey -e STUDIO_PG_META_URL=http://mbtest-meta:8080 \
  -e MULTIBASE_GATEWAY_URL=http://host.docker.internal:8098 -e SNIPPETS_MANAGEMENT_FOLDER=/tmp/snippets mb-studio:dev
# open http://localhost:3998
```
