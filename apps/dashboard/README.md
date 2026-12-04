# Experiment dashboard

Browse recorded repo-fixer runs, compare experiments, and inspect each run's patch,
grader output, and agent rounds. Run history still uses a read-only Postgres
connection. The dashboard binds to `127.0.0.1`.

## Set up the read-only role

From the repo root, install dependencies with `npm install`. If the local
database is not running or initialized, run `npm run db:up` and
`npm run db:schema` first.

From Git Bash or Bash at the repo root, create or update the role with a password
of your choice. The commands prompt for the password without displaying it.

```sh
read -rsp 'Dashboard password: ' dashboard_role_password; printf '\n'
MSYS2_ARG_CONV_EXCL='*' docker exec -i repo-fixer-db sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v "ro_password=$1"' sh "$dashboard_role_password" < db/dashboard-role.sql
unset dashboard_role_password
cp apps/dashboard/.env.example apps/dashboard/.env.local
```

Set `DASHBOARD_DATABASE_URL` in `apps/dashboard/.env.local` using the role
`dashboard_ro` and your password. Percent-encode any reserved URL characters
in the password. The dashboard does not use the harness's `DATABASE_URL`.
Set `BENCH_TASKS_DIR` to an absolute directory if the benchmark tasks are
outside the standard `bench/tasks` directory.

## Run

```sh
npm run reconcile -w apps/dashboard
npm run dev -w apps/dashboard
```

Open `http://127.0.0.1:3000`. Reconciliation reports each recorded-result
check, including input-only and combined token averages, and exits nonzero on
any mismatch. For a production-mode local server, run
`npm run build -w apps/dashboard` and `npm run start -w apps/dashboard`.

## Run queue and worker

After applying the database schema and creating `dashboard_ro`, set
`QUEUE_ROLE_PASSWORD` in the shell and run `npm run db:queue`. For example, from
Git Bash at the repo root:

```sh
read -rsp 'Queue role password: ' QUEUE_ROLE_PASSWORD; printf '\n'
export QUEUE_ROLE_PASSWORD
npm run db:queue
unset QUEUE_ROLE_PASSWORD
```

Set `DASHBOARD_QUEUE_DATABASE_URL` in `apps/dashboard/.env.local` using the
`dashboard_queue` role and its URL-encoded password. This connection has one
write path in the dashboard: inserting a validated dev request. The history
and request list continue to use `DASHBOARD_DATABASE_URL` and the read-only role.

The worker uses the harness owner's `DATABASE_URL` from the root `.env`. With
Docker and Postgres running and the workspaces built, start it from the repo
root with `npm run worker`. It processes one request at a time and only runs
dev tasks. The worker checks `WORKER_DAILY_CALL_BUDGET` before each launch.
Use **Start run** to queue a dev task. The page shows recent requests and links
to the live run as soon as the worker starts recording.

**Replay caveat.** In three dashboard runs with Run tests enabled, cached
responses lasted through the first `run_tests` call, and later rounds made
live model calls. Run-specific text in the test result changes the subsequent
requests and breaks cache matching. Pytest timing is one example of variable
text, and these observations did not isolate timing as the cause.

## Data and access limits

- The role gets `SELECT` on `tasks`, `runs`, and `steps`. Queries
  use read-only transactions with a five-second statement timeout. Pages
  display a warning when the connection has write privileges on `runs`.
- The dashboard has no login screen. Anyone who can reach the localhost server
  can view experiment data and queue dev runs when the queue is configured.
  The dashboard caps the queue at three active requests, and the worker applies
  its daily call budget before starting a run.
- Retry links come from a hand-written namespace map because the schema has no
  retry-link column. Averages and the never-read count use the final attempt per
  task. The infrastructure-error count includes all attempts.
- Stored tool output is truncated at 500 characters. The dashboard uses
  one-based recorded step indices as round numbers.
- Localization uses reference patches for display only. They are never shown to
  the agent. Missing or unreadable reference patches leave the metric undefined.
- The inferred 9/9 in the root README is absent from the run data. The
  20-round dev experiment contains a single task.
