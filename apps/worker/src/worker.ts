export interface RequestRow {
  id: string;
  task_id: unknown;
  prompt_version: unknown;
  tools_mode: unknown;
  max_rounds: unknown;
  run_tests: unknown;
  round_warning: unknown;
}

export interface RequestOptions {
  taskId: string;
  prompt: "v1" | "v2" | "v3";
  tools: "direct" | "mcp";
  maxRounds: number;
  runTests: boolean;
  roundWarning: boolean;
}

export interface RequestResult {
  status: "done" | "error";
  runId?: string;
  error?: string;
}

export interface QueueStore {
  recover(): Promise<void>;
  claim(): Promise<RequestRow | undefined>;
  taskSplit(id: string): Promise<string | undefined>;
  callsInLastDay(): Promise<number>;
  finish(id: string, result: RequestResult): Promise<void>;
  markRunInterrupted(runId: string): Promise<void>;
}

const validTaskId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-z0-9][a-z0-9-]*$(?![\s\S])/.test(id);

export function validateRequest(
  row: RequestRow,
  split: string | undefined,
): RequestOptions | string {
  const {
    task_id: taskId,
    prompt_version: prompt,
    tools_mode: tools,
    max_rounds: maxRounds,
    run_tests: runTests,
    round_warning: roundWarning,
  } = row;
  if (!validTaskId(taskId)) return "invalid task id";
  if (split !== "dev") return "task is missing or not dev";
  if (prompt !== "v1" && prompt !== "v2" && prompt !== "v3")
    return "invalid prompt version";
  if (tools !== "direct" && tools !== "mcp") return "invalid tools mode";
  if (
    typeof maxRounds !== "number" ||
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > 20
  )
    return "invalid max rounds";
  if (typeof runTests !== "boolean" || typeof roundWarning !== "boolean")
    return "invalid request flags";
  return { taskId, prompt, tools, maxRounds, runTests, roundWarning };
}

export function withinBudget(
  used: number,
  maxRounds: number,
  limit: number,
): boolean {
  return used + maxRounds <= limit;
}

interface WorkerOptions {
  store: QueueStore;
  budget: number;
  signal: AbortSignal;
  run(request: RequestOptions, signal: AbortSignal): Promise<RequestResult>;
  wait(signal: AbortSignal): Promise<void>;
}

export async function runWorker({
  store,
  budget,
  signal,
  run,
  wait,
}: WorkerOptions): Promise<void> {
  if (signal.aborted) return;
  await store.recover();
  while (!signal.aborted) {
    const row = await store.claim();
    if (row) {
      let result: RequestResult;
      try {
        const split = validTaskId(row.task_id)
          ? await store.taskSplit(row.task_id)
          : undefined;
        const options = validateRequest(row, split);
        if (typeof options === "string")
          result = { status: "error", error: options };
        else if (signal.aborted)
          result = { status: "error", error: "worker stopped" };
        else {
          if (
            !withinBudget(await store.callsInLastDay(), options.maxRounds, budget)
          ) {
            result = { status: "error", error: "daily budget reached" };
          } else if (signal.aborted)
            result = { status: "error", error: "worker stopped" };
          else result = await run(options, signal);
        }
      } catch {
        result = { status: "error", error: "worker could not process request" };
      }
      await store.finish(row.id, result);
      if (result.status === "error" && result.runId) {
        try {
          await store.markRunInterrupted(result.runId);
        } catch {
          // Startup recovery can still close a stale running row.
        }
      }
    }
    if (!signal.aborted) await wait(signal);
  }
}
