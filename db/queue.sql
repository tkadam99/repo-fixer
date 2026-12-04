\set ON_ERROR_STOP on
BEGIN;

CREATE TABLE IF NOT EXISTS public.run_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id text NOT NULL REFERENCES public.tasks(id),
  prompt_version text NOT NULL CHECK (prompt_version IN ('v1', 'v2', 'v3')),
  tools_mode text NOT NULL CHECK (tools_mode IN ('direct', 'mcp')),
  run_tests boolean NOT NULL,
  round_warning boolean NOT NULL,
  max_rounds integer NOT NULL CHECK (max_rounds BETWEEN 1 AND 20),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'done', 'error')),
  run_id uuid REFERENCES public.runs(id),
  error text,
  requested_at timestamptz DEFAULT now(),
  claimed_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS run_requests_status_requested_at_idx
  ON public.run_requests (status, requested_at);

-- psql expands variables outside dollar-quoted blocks.
SELECT set_config('repo_fixer.queue_password', :'queue_password', true) <> '' AS has_queue_password \gset
DO $$
BEGIN
  IF current_setting('repo_fixer.queue_password') = '' THEN
    RAISE EXCEPTION 'A non-empty queue_password is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dashboard_queue') THEN
    CREATE ROLE dashboard_queue;
  END IF;
  EXECUTE format(
    'ALTER ROLE dashboard_queue LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L',
    current_setting('repo_fixer.queue_password')
  );
END
$$;

SELECT current_database() AS queue_db \gset
GRANT CONNECT ON DATABASE :"queue_db" TO dashboard_queue;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM dashboard_queue;
GRANT USAGE ON SCHEMA public TO dashboard_queue;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM dashboard_queue;
GRANT SELECT ON public.tasks, public.run_requests TO dashboard_queue;
GRANT INSERT ON public.run_requests TO dashboard_queue;
ALTER ROLE dashboard_queue SET statement_timeout = '5s';

REVOKE ALL PRIVILEGES ON public.run_requests FROM dashboard_ro;
GRANT SELECT ON public.run_requests TO dashboard_ro;

COMMIT;
