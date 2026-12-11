-- Recipe for multibase_template (spec 5.5, measured in S0a). bootstrap.ts runs the three statements
-- one by one on ONE session connected to template1, retrying the whole sequence while
-- "being accessed by other users" (the pg_net worker and pg_cron launcher reconnect).

-- 1
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'postgres' AND pid <> pg_backend_pid();
-- 2
SELECT pg_sleep(0.3);
-- 3
CREATE DATABASE multibase_template TEMPLATE postgres;
-- 4 (after creation)
ALTER DATABASE multibase_template WITH ALLOW_CONNECTIONS false IS_TEMPLATE true;
