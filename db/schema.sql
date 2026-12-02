BEGIN;

CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY,
  language text NOT NULL CHECK (language IN ('python', 'javascript')),
  category text NOT NULL,
  difficulty text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  split text NOT NULL CHECK (split IN ('dev', 'heldout')),
  target_test text NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id text NOT NULL REFERENCES tasks (id),
  model text,
  prompt_version text,
  namespace text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error')),
  resolved boolean,
  target_passed boolean,
  suite_passed boolean,
  tokens_in integer DEFAULT 0,
  tokens_out integer DEFAULT 0,
  cost_usd numeric(10, 6) DEFAULT 0,
  latency_ms integer,
  total_ms integer,
  failure_category text,
  patch text,
  output text,
  patch_touched_tests boolean DEFAULT false,
  started_at timestamptz DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS steps (
  id bigserial PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  idx integer NOT NULL,
  type text NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz DEFAULT now(),
  UNIQUE (run_id, idx)
);

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS stop_reason text,
  ADD COLUMN IF NOT EXISTS rounds integer,
  ADD COLUMN IF NOT EXISTS model_calls integer,
  ADD COLUMN IF NOT EXISTS cached_calls integer,
  ADD COLUMN IF NOT EXISTS config jsonb;

ALTER TABLE steps
  ADD COLUMN IF NOT EXISTS text text,
  ADD COLUMN IF NOT EXISTS tool_calls jsonb,
  ADD COLUMN IF NOT EXISTS tool_results jsonb,
  ADD COLUMN IF NOT EXISTS tokens_in integer,
  ADD COLUMN IF NOT EXISTS tokens_out integer;

CREATE INDEX IF NOT EXISTS runs_task_id_idx ON runs (task_id);
CREATE INDEX IF NOT EXISTS runs_started_at_idx ON runs (started_at);
CREATE INDEX IF NOT EXISTS steps_run_id_idx ON steps (run_id);

COMMIT;
