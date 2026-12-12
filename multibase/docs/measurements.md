# multibase measurements

Host: the owner's PC (Windows 11, Docker Desktop, 23.5 GiB visible to Docker), 2026-12-11/12. Everything here was run on this machine by the scripts named; nothing is estimated unless it says so.

## Recovery (`node scripts/test-e2e.mjs --recovery`)

Stack under test: demo project + 2 e2e projects (A and B, all services incl. functions and pooler), 15 multibase containers.

| Scenario | Every project answers `/rest/v1/` (200) | Control plane reports all healthy | Notes |
|---|---|---|---|
| `docker compose down` (5 s) then `up -d` (command 11 s) | 11.5 s after `up` started | 15 s | per-project containers keep running through `down`; Caddy is recreated and its routes are pushed by the control plane at start |
| `docker restart` of all 15 containers at once (command 3 s) | 4.7 s (A, demo), 5.3 s (B) | 7 s | project containers restart by themselves; the control plane re-pushes routes |
| Before this work (owner's observation) | about 30 s route gap after a Caddy recreate | | route repair ran every 30 s |

What shrank the gap: routes are pushed first in `reconcile` (before tenant waits and container work), and the repair loop runs every 3 s instead of 30 s. One measured quirk: GoTrue's `/health` does not touch the database, so the first login after a database restart can meet a stale pooled connection and answer 500 once (1 retry in the run above); the next request succeeds. After both scenarios the suite checked that A's user can still log in, A's function answers, the pooler query returns A's row and Storage lists buckets (data and tenants survived).
Not measured: a real Windows reboot (needs the owner; 3-step check in the README).

## Load check (`node scripts/load-check.mjs`)

2 temporary projects (L1 loaded, L2 idle), all requests through Caddy on `*.localhost`, load generator on the same PC (so it also competes for CPU).

| Scenario | Requests | p50 ms | p95 ms | max ms | Errors |
|---|---|---|---|---|---|
| REST read, 200 concurrent, 5 rounds (L1) | 1000 | 187 | 309 | 347 | 0 |
| L2 (idle project) probe at the same time | 100 | 3 | 30 | 129 | 0 |
| Signup burst, 30 concurrent (L1) | 30 | 132 | 160 | 161 | 0 |
| Login burst, 30 concurrent (L1) | 30 | 178 | 179 | 179 | 0 |
| Login burst again | 30 | 83 | 99 | 100 | 0 |

Postgres client connections during the run: 32 idle before, peak 37, 36 after (auth 4, pgrst 9, shared services about 24); `max_connections` 300.

### What broke and the fix

| Finding | Evidence | Fix |
|---|---|---|
| With the first limits, 19 of 30 signups failed with HTTP 500 and the following logins with 400/500 | GoTrue log: `FATAL: too many connections for role "auth_<ref>"`. GoTrue's default pool is unbounded, the new role cap was 8 | `GOTRUE_DB_MAX_POOL_SIZE=6`, `GOTRUE_DB_MAX_IDLE_POOL_SIZE=2`: a burst queues inside GoTrue; re-run above: 0 errors |
| 20 projects could not fit in `max_connections=100` | default of the image | `max_connections=300`, `superuser_reserved_connections=10` (compose `command`) |

### Connection budget (chosen numbers)

| Role | Cap (`CONNECTION LIMIT`) | Pool setting under it |
|---|---|---|
| `auth_<ref>` | 8 | GoTrue pool 6, idle 2 |
| `pgrst_<ref>` | 10 | PostgREST `PGRST_DB_POOL=5` (+ schema cache and listener sessions) |
| `stor_<ref>` | 10 | Storage tenant pool (idle sessions close; 0 seen idle) |
| `rt_<ref>` | 12 | Realtime tenant, includes the replication session |
| `fn_<ref>` | 4 | functions use their own short sessions |
| `pool_<ref>` | 10 | Supavisor pool 8 per project (+2 for the `pgbouncer` auth_query manager) |

Measured idle cost of one project: about 2 sessions (PostgREST); loaded: pgrst 5 to 9 across 2 projects, auth up to 6. Typical use is a few sessions per project, so 20 projects fit in 300 with room; the caps (sum 56 per project) are a ceiling per project, not a promise that 20 projects can all peak at once. That case ends in "too many connections" for the last project to ask, never in the control plane being locked out (10 reserved superuser slots).

## Memory, one snapshot (`docker stats --no-stream`, idle after the load run)

| Container | MiB |
|---|---|
| auth-<ref> / rest-<ref> (one project, idle) | 11 / 12 (37 / 24 right after the load) |
| functions-<ref> (hello deployed, idle) | 33 (limit 512) |
| db | 192 |
| supavisor (new, shared) | 246 |
| imgproxy (new, shared) | 84 |
| storage / realtime / controlplane / caddy | 114 / 283 / 49 / 79 |

Creating a project with every service (auth, rest, storage, functions, pooler tenant) took 1.9 s from request to ACTIVE with images already pulled (single run).

## Scale (10 and 20 projects)

Skipped by the owner for this round; not measured, and no comparison with 20 stock stacks is made here.

## Review round 2026-12-12 (measured notes)

- `dash_<ref>` -> `SET ROLE postgres`: after `REVOKE pg_signal_backend FROM postgres` and `ALTER ROLE postgres NOCREATEDB NOCREATEROLE NOREPLICATION`, `pg_terminate_backend` on another project's session, `CREATE ROLE` and `CREATE DATABASE` are refused; table + RLS + policy + function in `public` still work (e2e check "dash_<ref> -> SET ROLE postgres").
- `dash_<ref>` cross-project read (PostgreSQL 17.12, 2026-12-12): before, `postgres` held `pg_monitor`, `pg_create_subscription` and ADMIN OPTION on anon/authenticated/service_role/authenticator/pg_monitor/pg_read_all_data/pg_create_subscription; as `dash_A`, `pg_stat_activity` showed the query text of 3 of 3 sessions of project B. After `REVOKE pg_monitor`, `REVOKE pg_create_subscription` and `REVOKE ADMIN OPTION FOR <role> FROM postgres`: 0 of 3, `pg_has_role(dash_A, 'pg_monitor' | 'pg_read_all_stats' | 'pg_create_subscription', 'USAGE')` false (e2e check "dash_<ref> -> no cross-project reads").
- `pg_read_all_data` through `dash_<ref>` (PostgreSQL 17.12, 2026-12-12): before, `postgres` was a member; as `dash_A`, `has_table_privilege(dash_A, 'pg_authid', 'SELECT')` true and `select count(*) from pg_authid` returned 51 rows (verifiers of every project's roles). In a rolled-back transaction `REVOKE pg_read_all_data FROM postgres CASCADE` made `pg_authid` and `pg_shadow` permission denied; of the project database's tables only some auth/realtime/storage ones lost SELECT (11 auth, the realtime message partitions, `storage.migrations`), which `dashReadStatements` grants back to `dash_<ref>` only. Other shared catalogs readable by every role stay metadata (`pg_database` names, `pg_auth_members`, `pg_db_role_setting` without secrets, empty `pg_user_mappings`/`pg_stat_replication`/`pg_replication_slots`); `pg_stat_statements` counters of other tenants are readable by PUBLIC as stock, their query text is `<insufficient privilege>`.
- `REVOKE ... FROM postgres` without CASCADE (PostgreSQL 17.12, rolled-back transaction): after `postgres` granted `anon`, `pg_monitor`, `pg_read_all_data` onward through its ADMIN OPTION, each plain revoke fails with `dependent privileges exist`; with CASCADE all succeed and the dependent grants are gone (e2e check "hardening.sql: succeeds twice in a row ...").
- Storage-api v1.96.0 admin port (5001): `GET /tenants/<unknown>` is HTTP 404 with an empty body (the data port answers 400 TenantNotFound, below). `hasTenant` treats exactly that as "no tenant"; any other non-200 throws.
- Realtime v2.181.0 with a non-superuser `DB_USER` that owns its database and `_realtime` schema: migrations ran (4 tables created) and the endpoint came up; throwaway role and database, dropped afterwards. Not applied to the live stack (see README, "Reviewed and accepted").
- `caddy hash-password` reads the password from stdin when it is not a terminal (caddy:2.11.9): the hash authenticated the password in a throwaway Caddy `basic_auth`, with and without the trailing newline.
- Storage-api v1.96.0: an unknown tenant answers HTTP 400 `{"error":"TenantNotFound","message":"Missing tenant config for tenant <id>"}`; this exact answer is the only one purge treats as "nothing to delete".
