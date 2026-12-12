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
