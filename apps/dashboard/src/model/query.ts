import { comparisonNamespaces, experiment } from "../config/experiments";
import { timestamp } from "./attempts";
import type { Attempt } from "./attempts";
import { outcomeLabels } from "./outcomes";
import type { Outcome } from "./outcomes";

export type SearchParams = Record<string, string | string[] | undefined>;
export const pageSize = 50;
export const groups = {
  experiments: "Experiments",
  smoke_validation: "Smoke and validation",
  issue_runs: "Issue runs",
  dashboard_runs: "Dashboard runs",
  all: "All",
};

export const sortColumns = {
  started: "Started (UTC)",
  experiment: "Experiment",
  task: "Task",
  split: "Split",
  model: "Model",
  prompt: "Prompt",
  tools: "Tool mode",
  attempt: "Attempt",
  rounds: "Rounds",
  tokensIn: "Input tokens",
  tokensOut: "Output tokens",
  calls: "Model calls",
  outcome: "Outcome",
} as const;

const first = (value: SearchParams[string]) => Array.isArray(value) ? value[0] ?? "" : value ?? "";

export function parseRunsQuery(params: SearchParams) {
  const group = first(params.group);
  const sort = first(params.sort);
  const split = first(params.split);
  const outcome = first(params.outcome);
  const page = first(params.page);
  return {
    group: Object.hasOwn(groups, group) ? group as keyof typeof groups : "experiments" as const,
    namespace: first(params.namespace).slice(0, 256),
    task: first(params.task).slice(0, 256),
    split: split === "dev" || split === "heldout" ? split : "",
    outcome: Object.hasOwn(outcomeLabels, outcome) ? outcome as Outcome : "",
    sort: Object.hasOwn(sortColumns, sort) ? sort as keyof typeof sortColumns : "started" as const,
    dir: first(params.dir) === "asc" ? "asc" as const : "desc" as const,
    page: /^\d+$/.test(page) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Number(page))) : 1,
  };
}

export function parseComparison(params: SearchParams) {
  const a = first(params.a);
  const b = first(params.b);
  return {
    a: comparisonNamespaces.includes(a) ? a : "baseline-v1",
    b: comparisonNamespaces.includes(b) ? b : "exp-runtests",
  };
}

export function clampPage(requested: number, total: number) {
  return Math.max(1, Math.min(requested, Math.ceil(total / pageSize)));
}

const valueForSort: Record<keyof typeof sortColumns, (run: Attempt) => string | number> = {
  started: (run) => timestamp(run.started_at),
  experiment: (run) => experiment(run.namespace).label,
  task: (run) => run.task_id,
  split: (run) => run.split,
  model: (run) => run.model ?? "",
  prompt: (run) => run.prompt_version ?? "",
  tools: (run) => String(run.config?.toolMode ?? ""),
  attempt: (run) => run.attempt,
  rounds: (run) => run.rounds ?? -1,
  tokensIn: (run) => run.tokens_in ?? -1,
  tokensOut: (run) => run.tokens_out ?? -1,
  calls: (run) => run.model_calls ?? -1,
  outcome: (run) => outcomeLabels[run.outcome],
};

export function runsPage(attempts: Attempt[], query: ReturnType<typeof parseRunsQuery>) {
  const inGroup = attempts.filter((run) => query.group === "all" || experiment(run.namespace).group === query.group);
  const namespaces = [...new Set(inGroup.flatMap((run) => run.namespace === null ? [] : [run.namespace]))].sort();
  const tasks = [...new Set(inGroup.map((run) => run.task_id))].sort();
  const filtered = inGroup.filter((run) =>
    (!query.namespace || run.namespace === query.namespace) && (!query.split || run.split === query.split) &&
    (!query.outcome || run.outcome === query.outcome) && (!query.task || run.task_id === query.task));
  const value = valueForSort[query.sort];
  filtered.sort((a, b) => {
    const x = value(a), y = value(b);
    const compare = x < y ? -1 : x > y ? 1 : 0;
    return compare * (query.dir === "asc" ? 1 : -1) ||
      timestamp(b.started_at) - timestamp(a.started_at) || a.id.localeCompare(b.id);
  });
  const total = filtered.length;
  const page = clampPage(query.page, total);
  return { page, total, namespaces, tasks, last: Math.max(1, Math.ceil(total / pageSize)),
    rows: filtered.slice((page - 1) * pageSize, page * pageSize) };
}

export function validRunId(id: string) {
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id) && id.length === 36;
}
