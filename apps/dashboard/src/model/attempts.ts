import { comparisonNamespaces, experiment, experiments } from "../config/experiments";
import { classifyOutcome } from "./outcomes";
import type { Outcome, OutcomeFields } from "./outcomes";

export interface RunSummary extends OutcomeFields {
  id: string;
  task_id: string;
  namespace: string | null;
  namespace_attempt: number;
  split: "dev" | "heldout";
  started_at: string | null;
  model: string | null;
  prompt_version: string | null;
  rounds: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  model_calls: number | null;
  cached_calls: number | null;
  config: Record<string, unknown> | null;
}

export interface Attempt extends RunSummary {
  outcome: Outcome;
  effectiveNamespace: string | null;
  attempt: number;
}

const groupKey = (namespace: string | null, task: string) => JSON.stringify([namespace, task]);

export function timestamp(value: string | null): number {
  return value ? Date.parse(value) || 0 : Number.NEGATIVE_INFINITY;
}

export function annotateAttempts(runs: RunSummary[]): Attempt[] {
  const failed = new Set(runs.filter((run) => {
    const outcome = classifyOutcome(run);
    return outcome !== "resolved" && outcome !== "in_progress";
  })
    .map((run) => groupKey(run.namespace, run.task_id)));
  const groups = new Map<string, Attempt[]>();

  for (const run of runs) {
    const metadata = experiment(run.namespace);
    const parent = "retryOf" in metadata ? metadata.retryOf : undefined;
    const effectiveNamespace = parent && failed.has(groupKey(parent, run.task_id)) ? parent : run.namespace;
    const key = groupKey(effectiveNamespace, run.task_id);
    const group = groups.get(key) ?? [];
    group.push({ ...run, outcome: classifyOutcome(run), effectiveNamespace, attempt: run.namespace_attempt });
    groups.set(key, group);
  }

  return Array.from(groups.values()).flatMap((group) => group
    .sort((a, b) =>
      Number(a.namespace !== a.effectiveNamespace) - Number(b.namespace !== b.effectiveNamespace) ||
      (a.namespace === b.namespace ? a.namespace_attempt - b.namespace_attempt : timestamp(a.started_at) - timestamp(b.started_at)) ||
      a.id.localeCompare(b.id))
    .map((run, index) => ({ ...run, attempt: index + 1 })));
}

export interface Localization {
  firstReadRound: number | null;
  firstEditRound: number | null;
}

function average(values: (number | null)[]) {
  const defined = values.filter((value): value is number => value !== null);
  return defined.length ? defined.reduce((total, value) => total + value, 0) / defined.length : null;
}

export function summarizeExperiments(attempts: Attempt[], localization: ReadonlyMap<string, Localization>) {
  const completed = attempts.filter((run) => run.outcome !== "in_progress");
  const effectiveNamespaces = new Set(completed.map((run) => run.effectiveNamespace));
  const namespaces = Object.keys(experiments).filter((namespace) =>
    comparisonNamespaces.includes(namespace) ||
    (experiments[namespace].retryOf && effectiveNamespaces.has(namespace)));
  return namespaces.map((namespace) => {
    const runs = completed.filter((run) => run.effectiveNamespace === namespace);
    const tasks = new Map<string, Attempt[]>();
    for (const run of runs) {
      const group = tasks.get(run.task_id) ?? [];
      group.push(run);
      tasks.set(run.task_id, group);
    }
    const perTask = Array.from(tasks, ([task, rows]) => {
      rows.sort((a, b) => a.attempt - b.attempt);
      return { task, first: rows[0], final: rows[rows.length - 1] };
    });
    const final = perTask.map((task) => task.final);
    const firstReads = final.map((run) => localization.get(run.id)?.firstReadRound ?? null);
    return {
      namespace,
      perTask,
      runCount: runs.length,
      taskCount: perTask.length,
      splits: [...new Set(runs.map((run) => run.split))].sort(),
      firstResolved: perTask.filter(({ first }) => first.outcome === "resolved").length,
      eventuallyResolved: final.filter((run) => run.outcome === "resolved").length,
      infrastructureErrors: runs.filter((run) => run.outcome === "infrastructure_error").length,
      avgRounds: average(final.map((run) => run.rounds)),
      avgTokensIn: average(final.map((run) => run.tokens_in)),
      avgTokensOut: average(final.map((run) => run.tokens_out)),
      avgTokensTotal: average(final.map((run) =>
        run.tokens_in === null || run.tokens_out === null ? null : run.tokens_in + run.tokens_out)),
      avgModelCalls: average(final.map((run) => run.model_calls)),
      avgFirstRead: average(firstReads),
      neverRead: firstReads.filter((round) => round === null).length,
    };
  });
}
