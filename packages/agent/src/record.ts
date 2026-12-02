import type { RunResult } from "@repo-fixer/core";
import type { Database, LoadedTask, StepRecord } from "@repo-fixer/harness";
import type { AgentResult } from "./agent.js";
import { createRedactor, redactTask, safeReason } from "./redact.js";

interface RecordDependencies {
  db: Database;
  onStepError?: (message: string) => void;
}

export function redactJson(
  value: unknown,
  redact: (text: string) => string,
): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value))
    return value.map((item) => redactJson(item, redact));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redact(key),
        redactJson(item, redact),
      ]),
    );
  }
  return value;
}

export async function recordAgentRun(
  {
    db,
    onStepError = (message) => {
      process.stderr.write(`${message}\n`);
    },
  }: RecordDependencies,
  task: LoadedTask,
  verdict: RunResult,
  result: AgentResult,
  meta: { namespace: string; model: string; issueUrl?: string },
): Promise<string> {
  const redact = createRedactor();
  const runId = await db.recordRun(
    redactTask(task, redact),
    {
      ...verdict,
      taskId: redact(verdict.taskId),
      output: redact(verdict.output),
      ...(verdict.applyError !== undefined && {
        applyError: redact(verdict.applyError),
      }),
    },
    {
      patch: redact(result.patch),
      namespace: redact(meta.namespace),
      model: redact(meta.model),
      promptVersion: redact(result.promptVersion),
      stopReason: redact(result.stopReason),
      rounds: result.rounds,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      modelCalls: result.modelCalls,
      cachedCalls: result.cachedCalls,
      config: {
        ...result.config,
        ...(meta.issueUrl && { issueUrl: redact(meta.issueUrl) }),
      },
    },
  );

  try {
    const steps: StepRecord[] = result.steps.map((step) => ({
      idx: step.round,
      type: "agent_round",
      text: redact(step.text),
      toolCalls: step.toolCalls.map((call) => redactJson(call, redact)),
      toolResults: step.toolResults.map((toolResult) =>
        redactJson(toolResult, redact),
      ),
      tokensIn: step.tokens.input,
      tokensOut: step.tokens.output,
      content: {
        cumulativeInput: step.tokens.cumulativeInput,
        cumulativeOutput: step.tokens.cumulativeOutput,
      },
    }));
    await db.recordSteps(runId, steps);
  } catch (error) {
    onStepError(
      `Could not record steps for run ${redact(runId)}: ${safeReason(error, redact)}`,
    );
  }
  return runId;
}
