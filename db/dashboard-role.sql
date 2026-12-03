\set ON_ERROR_STOP on
BEGIN;

-- psql expands variables outside dollar-quoted blocks.
SELECT set_config('repo_fixer.dashboard_password', :'ro_password', true) <> '' AS has_dashboard_password \gset
DO $$
BEGIN
  IF current_setting('repo_fixer.dashboard_password') = '' THEN
    RAISE EXCEPTION 'A non-empty ro_password is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dashboard_ro') THEN
    CREATE ROLE dashboard_ro;
  END IF;
  EXECUTE format(
    'ALTER ROLE dashboard_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
    current_setting('repo_fixer.dashboard_password')
  );
END
$$;

SELECT current_database() AS dashboard_db \gset
GRANT CONNECT ON DATABASE :"dashboard_db" TO dashboard_ro;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM dashboard_ro;
GRANT USAGE ON SCHEMA public TO dashboard_ro;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM dashboard_ro;
GRANT SELECT ON TABLE public.tasks, public.runs, public.steps TO dashboard_ro;
ALTER ROLE dashboard_ro SET default_transaction_read_only = on;
ALTER ROLE dashboard_ro SET statement_timeout = '5s';

COMMIT;
