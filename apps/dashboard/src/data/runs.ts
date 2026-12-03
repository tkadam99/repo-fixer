import "server-only";
import type { PoolClient } from "pg";
import { experiments } from "../config/experiments";
import { annotateAttempts, summarizeExperiments } from "../model/attempts";
import type { Localization, RunSummary } from "../model/attempts";
import { displayData, toolCalls, toolResults } from "../model/display-data";
import { localize } from "../model/localization";
import { readOnly } from "./db";
import { referenceReader } from "./references";

interface RunDetails extends Omit<RunSummary, "namespace_attempt"> {
  language: string;
  category: string;
  difficulty: string;
  target_test: string;
  target_passed: boolean | null;
  suite_passed: boolean | null;
  cost_usd: string | null;
  latency_ms: number | null;
  total_ms: number | null;
  patch: string | null;
  output: string | null;
  patch_touched_tests: boolean | null;
  finished_at: string | null;
}

interface StoredStep {
  idx: number;
  text: string | null;
  tool_calls: unknown;
  tool_results: unknown;
  tokens_in: number | null;
  tokens_out: number | null;
}

function clean<T>(value: T): T {
  return displayData(value, process.env.DASHBOARD_DATABASE_URL) as T;
}

async function summaries(client: PoolClient, namespaces: string[] | null, task: string | null) {
  const { rows } = await client.query<RunSummary>(
    `SELECT r.id, r.task_id, r.namespace, t.split, r.started_at, r.model,
      r.prompt_version, r.rounds, r.tokens_in, r.tokens_out, r.model_calls,
      r.cached_calls, r.config, r.status, r.stop_reason, r.failure_category, r.resolved,
      row_number() OVER (PARTITION BY r.task_id, r.namespace ORDER BY r.started_at, r.id)::int AS namespace_attempt
     FROM runs r JOIN tasks t ON t.id = r.task_id
     WHERE ($1::text[] IS NULL OR r.namespace = ANY($1)) AND ($2::text IS NULL OR r.task_id = $2)`,
    [namespaces, task],
  );
  return clean(rows);
}

export async function listRuns() {
  return readOnly(async (client) => annotateAttempts(await summaries(client, null, null)));
}

export async function runDetail(id: string) {
  const result = await readOnly(async (client) => {
    const { rows } = await client.query<RunDetails>(
      `SELECT r.*, t.split, t.language, t.category, t.difficulty, t.target_test
       FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1::uuid`, [id]);
    const run = rows[0];
    if (!run) return null;
    const siblings = annotateAttempts(await summaries(client, null, run.task_id));
    const steps = await client.query<StoredStep>(
      `SELECT s.idx, s.text, s.tool_results, s.tokens_in, s.tokens_out,
         (SELECT jsonb_agg(jsonb_build_object('id', c.value->'id', 'name', c.value->'name',
                   'arguments', c.value->'arguments') ORDER BY c.ordinality)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.tool_calls) = 'array'
               THEN s.tool_calls ELSE '[]'::jsonb END) WITH ORDINALITY c) AS tool_calls
       FROM steps s WHERE s.run_id = $1::uuid ORDER BY s.idx`, [id]);
    return {
      run: clean(run),
      siblings,
      steps: clean(steps.rows).map((step) => ({ ...step, tool_calls: toolCalls(step.tool_calls),
        tool_results: toolResults(step.tool_results) })),
    };
  });
  const data = result.data;
  if (!data) return { ...result, data: null };
  const taskId = data.run.task_id;
  const paths = await referenceReader(new Set([taskId]))(taskId);
  return { ...result, data: { ...data, localization: localize(data.steps, paths) } };
}

export async function experimentResults() {
  const namespaces = Object.keys(experiments).filter((key) => experiments[key].group === "experiments");
  const result = await readOnly(async (client) => {
    const runs = await summaries(client, namespaces, null);
    const steps = await client.query<{ run_id: string; idx: number; tool_calls: unknown }>(
      `SELECT s.run_id, s.idx,
         (SELECT jsonb_agg(jsonb_build_object('name', c.value->'name',
                   'arguments', jsonb_build_object('path', c.value->'arguments'->'path')) ORDER BY c.ordinality)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.tool_calls) = 'array'
               THEN s.tool_calls ELSE '[]'::jsonb END) WITH ORDINALITY c
          WHERE c.value->>'name' IN ('read_file', 'edit_file')) AS tool_calls
       FROM steps s WHERE s.run_id = ANY($1::uuid[]) ORDER BY s.run_id, s.idx`,
      [runs.map((run) => run.id)],
    );
    return { runs, steps: clean(steps.rows) };
  });
  const { runs, steps } = result.data;
  const byRun = new Map<string, { idx: number; tool_calls: ReturnType<typeof toolCalls> }[]>();
  for (const step of steps) {
    const group = byRun.get(step.run_id) ?? [];
    group.push({ idx: step.idx, tool_calls: toolCalls(step.tool_calls) });
    byRun.set(step.run_id, group);
  }

  const reference = referenceReader(new Set(runs.map((run) => run.task_id)));
  const localization = new Map<string, Localization>();
  await Promise.all(runs.map(async (run) => {
    localization.set(run.id, localize(byRun.get(run.id) ?? [], await reference(run.task_id)));
  }));
  return { canWrite: result.canWrite, data: summarizeExperiments(annotateAttempts(runs), localization) };
}
