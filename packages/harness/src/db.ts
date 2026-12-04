import pg from "pg";
import type { PoolClient } from "pg";
import type { RunResult } from "@repo-fixer/core";
import type { LoadedTask } from "./task.js";

const { Pool } = pg;

export interface RunMeta {
  model?: string;
  promptVersion?: string;
  namespace?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  latencyMs?: number;
  totalMs?: number;
  patch?: string;
  stopReason?: string;
  rounds?: number;
  modelCalls?: number;
  cachedCalls?: number;
  config?: Record<string, unknown>;
}

export interface StepRecord {
  idx: number;
  type: string;
  content: Record<string, unknown>;
  text: string;
  toolCalls: readonly unknown[];
  toolResults: readonly unknown[];
  tokensIn: number;
  tokensOut: number;
}

export interface StoredRun {
  id: string;
  taskId: string;
  status: string;
  resolved: boolean | null;
  targetPassed: boolean | null;
  suitePassed: boolean | null;
  failureCategory: string | null;
  patchTouchedTests: boolean;
  latencyMs: number | null;
  totalMs: number | null;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  patch: string | null;
  output: string | null;
  stopReason: string | null;
  rounds: number | null;
  modelCalls: number | null;
  cachedCalls: number | null;
  config: Record<string, unknown> | null;
}

export interface Database {
  upsertTask(task: LoadedTask): Promise<void>;
  recordRun(
    task: LoadedTask,
    result: RunResult,
    meta?: RunMeta,
  ): Promise<string>;
  recordError(
    task: LoadedTask,
    error: unknown,
    meta?: RunMeta,
  ): Promise<string>;
  recordSteps(runId: string, steps: StepRecord[]): Promise<void>;
  startRun(task: LoadedTask, meta?: RunMeta): Promise<string>;
  recordStep(runId: string, step: StepRecord): Promise<void>;
  finishRun(runId: string, verdict: RunResult, meta?: RunMeta): Promise<void>;
  failRun(runId: string, error: unknown, meta?: RunMeta): Promise<void>;
  getRun(id: string): Promise<StoredRun | undefined>;
  close(): Promise<void>;
}

type Outcome = Pick<
  StoredRun,
  | "status"
  | "resolved"
  | "targetPassed"
  | "suitePassed"
  | "failureCategory"
  | "patchTouchedTests"
> & { output: string };
type RunRow = Omit<StoredRun, "costUsd"> & { costUsd: string };

function connectionError(): Error {
  return new Error(
    "Could not connect to Postgres. Is it running? Try npm run db:up",
  );
}

function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof pg.DatabaseError) {
    return (
      error.code?.startsWith("08") === true ||
      /^57P0[123]$/.test(error.code ?? "")
    );
  }
  const code = "code" in error ? error.code : undefined;
  return (
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    error.message.startsWith("Connection terminated")
  );
}

function int4(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.max(-2_147_483_648, Math.min(2_147_483_647, Math.round(value)));
}

function withoutNuls(value: string): string {
  return value.replaceAll("\0", "");
}

function safeError(error: unknown): string {
  const description =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === "string"
        ? `Error: ${error}`
        : "Unknown error";
  return withoutNuls(description)
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"'<>]*/gi, "[redacted]")
    .slice(0, 1_000);
}

async function upsertTask(client: PoolClient, task: LoadedTask): Promise<void> {
  await client.query(
    `INSERT INTO tasks (id, language, category, difficulty, split, target_test)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET language = EXCLUDED.language,
       category = EXCLUDED.category, difficulty = EXCLUDED.difficulty,
       split = EXCLUDED.split, target_test = EXCLUDED.target_test`,
    [
      task.id,
      task.language,
      task.category,
      task.difficulty,
      task.split,
      task.targetTest,
    ],
  );
}

export function createDatabase(
  connectionString = process.env.DATABASE_URL,
): Database {
  if (!connectionString?.trim())
    throw new Error("Set DATABASE_URL to connect to Postgres");
  const pool = new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
  });
  // The pool discards failed idle connections. Avoid emitting driver details.
  pool.on("error", () => {});
  let closing: Promise<void> | undefined;

  async function withClient<T>(
    action: (client: PoolClient) => Promise<T>,
    transaction = false,
  ): Promise<T> {
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch {
      throw connectionError();
    }

    let discard = false;
    try {
      if (transaction) await client.query("BEGIN");
      const result = await action(client);
      if (transaction) await client.query("COMMIT");
      return result;
    } catch (error) {
      if (transaction) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
      }
      if (isConnectionFailure(error)) {
        discard = true;
        throw connectionError();
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  function insertRun(
    task: LoadedTask,
    outcome: Outcome,
    meta: RunMeta,
  ): Promise<string> {
    const { costUsd = 0 } = meta;
    return withClient(async (client) => {
      await upsertTask(client, task);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO runs (
           task_id, model, prompt_version, namespace, status, resolved, target_passed,
           suite_passed, failure_category, patch, output, patch_touched_tests,
           tokens_in, tokens_out, cost_usd, latency_ms, total_ms,
           stop_reason, rounds, model_calls, cached_calls, config, finished_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, now())
         RETURNING id`,
        [
          task.id,
          meta.model ?? null,
          meta.promptVersion ?? null,
          meta.namespace ?? null,
          outcome.status,
          outcome.resolved,
          outcome.targetPassed,
          outcome.suitePassed,
          outcome.failureCategory,
          meta.patch === undefined
            ? null
            : withoutNuls(meta.patch).slice(0, 1_048_576),
          withoutNuls(outcome.output).slice(-20_000),
          outcome.patchTouchedTests,
          int4(meta.tokensIn) ?? 0,
          int4(meta.tokensOut) ?? 0,
          Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0,
          int4(meta.latencyMs),
          int4(meta.totalMs),
          meta.stopReason ?? null,
          int4(meta.rounds),
          int4(meta.modelCalls),
          int4(meta.cachedCalls),
          meta.config ?? null,
        ],
      );
      return rows[0].id;
    }, true);
  }

  async function updateRun(
    runId: string,
    outcome: Outcome,
    meta: RunMeta,
  ): Promise<void> {
    const { costUsd = 0 } = meta;
    await withClient(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE runs SET status = $2, resolved = $3, target_passed = $4,
           suite_passed = $5, failure_category = $6, patch = $7, output = $8,
           patch_touched_tests = $9, tokens_in = $10, tokens_out = $11,
           cost_usd = $12, latency_ms = $13, total_ms = $14, stop_reason = $15,
           rounds = $16, model_calls = $17, cached_calls = $18,
           config = COALESCE($19, config), model = COALESCE($20, model),
           prompt_version = COALESCE($21, prompt_version),
           namespace = COALESCE($22, namespace), finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [
          runId,
          outcome.status,
          outcome.resolved,
          outcome.targetPassed,
          outcome.suitePassed,
          outcome.failureCategory,
          meta.patch === undefined
            ? null
            : withoutNuls(meta.patch).slice(0, 1_048_576),
          withoutNuls(outcome.output).slice(-20_000),
          outcome.patchTouchedTests,
          int4(meta.tokensIn) ?? 0,
          int4(meta.tokensOut) ?? 0,
          Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0,
          int4(meta.latencyMs),
          int4(meta.totalMs),
          meta.stopReason ?? null,
          int4(meta.rounds),
          int4(meta.modelCalls),
          int4(meta.cachedCalls),
          meta.config ?? null,
          meta.model ?? null,
          meta.promptVersion ?? null,
          meta.namespace ?? null,
        ],
      );
      if (rowCount !== 1) throw new Error("Expected a running run to update.");
    });
  }

  return {
    upsertTask: (task) => withClient((client) => upsertTask(client, task)),
    startRun(task, meta = {}) {
      return withClient(async (client) => {
        await upsertTask(client, task);
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO runs (task_id, model, prompt_version, namespace, status, config)
           VALUES ($1, $2, $3, $4, 'running', $5) RETURNING id`,
          [
            task.id,
            meta.model ?? null,
            meta.promptVersion ?? null,
            meta.namespace ?? null,
            meta.config ?? null,
          ],
        );
        return rows[0].id;
      }, true);
    },
    async recordStep(runId, step) {
      await withClient(async (client) => {
        await client.query(
          `INSERT INTO steps (run_id, idx, type, content, text, tool_calls, tool_results, tokens_in, tokens_out)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (run_id, idx) DO NOTHING`,
          [
            runId,
            step.idx,
            step.type,
            step.content,
            step.text,
            JSON.stringify(step.toolCalls),
            JSON.stringify(step.toolResults),
            int4(step.tokensIn),
            int4(step.tokensOut),
          ],
        );
      });
    },
    finishRun(runId, result, meta = {}) {
      return updateRun(
        runId,
        {
          status: "done",
          resolved: result.resolved,
          targetPassed: result.targetPassed,
          suitePassed: result.suitePassed,
          failureCategory: result.failure ?? null,
          patchTouchedTests: result.patchTouchedTests ?? false,
          output: result.output,
        },
        { ...meta, totalMs: meta.totalMs ?? result.durationMs },
      );
    },
    failRun(runId, error, meta = {}) {
      return updateRun(
        runId,
        {
          status: "error",
          resolved: null,
          targetPassed: null,
          suitePassed: null,
          failureCategory: "error",
          patchTouchedTests: false,
          output: safeError(error),
        },
        meta,
      );
    },
    recordRun(task, result, meta = {}) {
      return insertRun(
        task,
        {
          status: "done",
          resolved: result.resolved,
          targetPassed: result.targetPassed,
          suitePassed: result.suitePassed,
          failureCategory: result.failure ?? null,
          patchTouchedTests: result.patchTouchedTests ?? false,
          output: result.output,
        },
        { ...meta, totalMs: meta.totalMs ?? result.durationMs },
      );
    },
    recordError(task, error, meta = {}) {
      return insertRun(
        task,
        {
          status: "error",
          resolved: null,
          targetPassed: null,
          suitePassed: null,
          failureCategory: "error",
          patchTouchedTests: false,
          output: safeError(error),
        },
        meta,
      );
    },
    async recordSteps(runId, steps) {
      if (steps.length === 0) return;
      await withClient(async (client) => {
        for (const step of steps) {
          await client.query(
            `INSERT INTO steps (run_id, idx, type, content, text, tool_calls, tool_results, tokens_in, tokens_out)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              runId,
              step.idx,
              step.type,
              step.content,
              step.text,
              JSON.stringify(step.toolCalls),
              JSON.stringify(step.toolResults),
              int4(step.tokensIn),
              int4(step.tokensOut),
            ],
          );
        }
      }, true);
    },
    getRun(id) {
      return withClient(async (client) => {
        const {
          rows: [row],
        } = await client.query<RunRow>(
          `SELECT id, task_id AS "taskId", status, resolved, target_passed AS "targetPassed",
             suite_passed AS "suitePassed", failure_category AS "failureCategory",
             COALESCE(patch_touched_tests, false) AS "patchTouchedTests",
             latency_ms AS "latencyMs", total_ms AS "totalMs",
             COALESCE(tokens_in, 0) AS "tokensIn", COALESCE(tokens_out, 0) AS "tokensOut",
             COALESCE(cost_usd, 0) AS "costUsd", patch, output, stop_reason AS "stopReason",
             rounds, model_calls AS "modelCalls", cached_calls AS "cachedCalls", config
           FROM runs WHERE id = $1`,
          [id],
        );
        if (row) return { ...row, costUsd: Number(row.costUsd) };
      });
    },
    close() {
      return (closing ??= pool.end());
    },
  };
}
