-- Spec 5.5: stock login roles are replaced by per-project roles, so they cannot log in.
-- supabase_admin and pgbouncer stay LOGIN (supabase_admin: provisioning; pgbouncer: Supavisor auth_query).
-- Run as supabase_admin; idempotent. Passwords of the two remaining roles are set from the environment.
ALTER ROLE authenticator NOLOGIN;
ALTER ROLE supabase_auth_admin NOLOGIN;
ALTER ROLE supabase_storage_admin NOLOGIN;
ALTER ROLE postgres NOLOGIN;
ALTER ROLE supabase_etl_admin NOLOGIN;
ALTER ROLE supabase_read_only_user NOLOGIN;
ALTER ROLE supabase_replication_admin NOLOGIN;
-- Every project's dash_<ref> is a member of `postgres` (Studio's SQL editor can SET ROLE postgres). The stock role carries
-- cluster-wide powers a project owner must not have over the other projects: pg_signal_backend (pg_terminate_backend on other
-- projects' non-superuser sessions) and CREATEROLE / CREATEDB / REPLICATION (roles and databases that outlive the project's deletion).
-- Measured safe for Studio's table editor, RLS, policies and functions in public (scripts/test-e2e.mjs). Both are idempotent.
REVOKE pg_signal_backend FROM postgres;
ALTER ROLE postgres NOCREATEDB NOCREATEROLE NOREPLICATION;
-- The stock `postgres` also holds pg_monitor (-> pg_read_all_stats, pg_read_all_settings, pg_stat_scan_tables) and pg_create_subscription.
-- pg_read_all_stats makes pg_stat_activity show the QUERY TEXT of every session in the cluster, i.e. project A's dashboard could read
-- what project B's sessions run (measured: 3 of 3 rows). pg_create_subscription lets a project owner open outbound replication connections.
REVOKE pg_monitor FROM postgres;
REVOKE pg_create_subscription FROM postgres;
-- ADMIN OPTION on a role lets its holder GRANT that role to anyone (PG16+ inherits it through SET ROLE postgres), so a project owner
-- could hand the shared API roles (or pg_* powers) to a role of their choosing. Membership stays; only the right to re-grant goes.
-- (PostgreSQL 17: REVOKE ADMIN OPTION FOR <role> FROM <member>.) pg_read_all_data stays as a member: it is per database, and dash_<ref>
-- can connect to its own database only (e2e check "dash_<ref> + GET /connection").
REVOKE ADMIN OPTION FOR anon FROM postgres;
REVOKE ADMIN OPTION FOR authenticated FROM postgres;
REVOKE ADMIN OPTION FOR service_role FROM postgres;
REVOKE ADMIN OPTION FOR authenticator FROM postgres;
REVOKE ADMIN OPTION FOR pg_read_all_data FROM postgres;
