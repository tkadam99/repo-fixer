import "server-only";
import { readdir } from "node:fs/promises";
import pg from "pg";
import { readOnly } from "./db";
import { displayData } from "../model/display-data";
import { benchDirectory } from "./references";

let pool: pg.Pool | undefined;

export class QueueRequestError extends Error {}

interface RunOptions {
  taskId: unknown;
  prompt: unknown;
  tools: unknown;
  runTests: unknown;
  roundWarning: unknown;
  maxRounds: unknown;
}

export function queueConfigured(): boolean {
  return Boolean(process.env.DASHBOARD_QUEUE_DATABASE_URL?.trim());
}

function queuePool(): pg.Pool {
  const connectionString = process.env.DASHBOARD_QUEUE_DATABASE_URL;
  if (!connectionString?.trim())
    throw new QueueRequestError(
      "Set up the queue connection before starting a run.",
    );
  if (pool) return pool;
  const url = new URL(connectionString);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.username ||
    !url.password ||
    !url.hostname ||
    url.pathname.length < 2
  ) {
    throw new QueueRequestError("The queue connection URL is incomplete.");
  }
  pool = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 3_000,
  });
  pool.on("error", () => {});
  return pool;
}

// Keep this in sync with validTaskId in apps/worker/src/worker.ts.
const validTaskId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z0-9][a-z0-9-]*$(?![\s\S])/.test(id);

export function devTaskIds() {
  return readOnly(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM tasks WHERE split = 'dev' ORDER BY id",
    );
    const entries = await readdir(benchDirectory(), { withFileTypes: true });
    const folders = new Set(
      entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
    );
    return rows
      .map(({ id }) => id)
      .filter((id) => validTaskId(id) && folders.has(id));
  });
}

export async function enqueueRun(options: RunOptions): Promise<string> {
  const { taskId, prompt, tools, runTests, roundWarning, maxRounds } = options;
  if (!validTaskId(taskId))
    throw new QueueRequestError("That task cannot be run from the dashboard.");
  if (prompt !== "v1" && prompt !== "v2" && prompt !== "v3")
    throw new QueueRequestError("Choose a valid prompt version.");
  if (tools !== "direct" && tools !== "mcp")
    throw new QueueRequestError("Choose a valid tools mode.");
  if (typeof runTests !== "boolean" || typeof roundWarning !== "boolean")
    throw new QueueRequestError("Run options must be boolean.");
  if (
    typeof maxRounds !== "number" ||
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > 20
  )
    throw new QueueRequestError(
      "Max rounds must be a whole number from 1 to 20.",
    );
  if (!(await devTaskIds()).data.includes(taskId))
    throw new QueueRequestError("Choose a dev task.");

  const client = await queuePool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const {
      rows: [role],
    } = await client.query<{ allowed: boolean }>(
      "SELECT current_user = 'dashboard_queue' AS allowed",
    );
    if (!role.allowed)
      throw new QueueRequestError(
        "Use the dashboard_queue role to start runs.",
      );
    // Serialize submissions so the next count sees any preceding enqueue.
    await client.query(
      "SELECT pg_advisory_xact_lock($1, $2)",
      [1_914_720_435, 2],
    );
    const {
      rows: [capacity],
    } = await client.query<{ full: boolean }>(
      "SELECT count(*) >= 3 AS full FROM run_requests WHERE status IN ('queued', 'claimed')",
    );
    if (capacity.full)
      throw new QueueRequestError(
        "The queue already has 3 active requests. Try again when one finishes.",
      );
    const {
      rows: [request],
    } = await client.query<{ id: string }>(
      `INSERT INTO run_requests (task_id, prompt_version, tools_mode, run_tests, round_warning, max_rounds)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [taskId, prompt, tools, runTests, roundWarning, maxRounds],
    );
    await client.query("COMMIT");
    return request.id;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

interface RecentRequest {
  id: string;
  task_id: string;
  prompt_version: string;
  tools_mode: string;
  run_tests: boolean;
  round_warning: boolean;
  max_rounds: number;
  status: string;
  error: string | null;
  requested_at: string | null;
  linked_run_id: string | null;
  has_active_requests: boolean;
}

export function recentRequests() {
  return readOnly(async (client) => {
    const { rows } = await client.query<RecentRequest>(
      `SELECT q.id, q.task_id, q.prompt_version, q.tools_mode, q.run_tests, q.round_warning,
              q.max_rounds, q.status, q.error, q.requested_at,
              CASE q.status WHEN 'claimed' THEN live.id WHEN 'done' THEN q.run_id END AS linked_run_id,
              EXISTS (SELECT 1 FROM run_requests WHERE status IN ('queued', 'claimed')) AS has_active_requests
       FROM run_requests q
       LEFT JOIN LATERAL (
         SELECT r.id FROM runs r
         WHERE q.status = 'claimed' AND r.namespace = 'dashboard' AND r.status = 'running'
           AND r.task_id = q.task_id AND r.started_at >= q.claimed_at
         ORDER BY r.started_at DESC, r.id DESC LIMIT 1
       ) live ON true
       ORDER BY q.requested_at DESC NULLS LAST, q.id DESC LIMIT 10`,
    );
    const history = displayData(
      displayData(rows, process.env.DASHBOARD_DATABASE_URL),
      process.env.DASHBOARD_QUEUE_DATABASE_URL,
    ) as RecentRequest[];
    return { history, active: history[0]?.has_active_requests ?? false };
  });
}
