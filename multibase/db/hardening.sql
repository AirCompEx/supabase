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
