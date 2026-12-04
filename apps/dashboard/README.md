# Experiment dashboard

Browse recorded repo-fixer runs, compare experiments, and inspect each run's patch,
grader output, and agent rounds. The dashboard reads Postgres and binds to
`127.0.0.1`. It has no mutation routes and cannot start an agent run.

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

The queue role can insert requests. The dashboard reader can only read them.
The worker uses the harness owner's `DATABASE_URL` from the root `.env`. With
Docker and Postgres running and the workspaces built, start it from the repo
root with `npm run worker`. It processes one request at a time and only runs
dev tasks. The worker checks `WORKER_DAILY_CALL_BUDGET` before each launch.
The dashboard has no queue submission UI.

## Data and access limits

- The role gets `SELECT` on `tasks`, `runs`, and `steps`. Queries
  use read-only transactions with a five-second statement timeout. Pages
  display a warning when the connection has write privileges on `runs`.
- The dashboard has no login screen. Keep the server on localhost. Anyone who
  can reach it can view the displayed experiment data.
- Retry links come from a hand-written namespace map because the schema has no
  retry-link column. Averages and the never-read count use the final attempt per
  task. The infrastructure-error count includes all attempts.
- Stored tool output is truncated at 500 characters. The dashboard uses
  one-based recorded step indices as round numbers.
- Localization uses reference patches for display only. They are never shown to
  the agent. Missing or unreadable reference patches leave the metric undefined.
- The inferred 9/9 in the root README is absent from the run data. The
  20-round dev experiment contains a single task.
