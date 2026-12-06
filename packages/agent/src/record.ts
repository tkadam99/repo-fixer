import type { RunResult } from "@repo-fixer/core";
import type {
  Database,
  LoadedTask,
  RunMeta,
  StepRecord,
} from "@repo-fixer/harness";
import type { AgentResult, AgentStep } from "./agent.js";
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

export function redactVerdict(
  verdict: RunResult,
  redact: (text: string) => string,
): RunResult {
  return {
    ...verdict,
    taskId: redact(verdict.taskId),
    output: redact(verdict.output),
    ...(verdict.applyError !== undefined && {
      applyError: redact(verdict.applyError),
    }),
  };
}

export function redactAgentConfig(
  config: AgentResult["config"],
  redact: (text: string) => string,
) {
  if (!config.retrieval) return config;
  return {
    ...config,
    retrieval: { ...config.retrieval, corpus: redact(config.retrieval.corpus) },
  };
}

export function agentRunMeta(
  result: AgentResult,
  meta: { namespace: string; model: string; issueUrl?: string },
  redact: (text: string) => string,
): RunMeta {
  return {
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
      ...redactAgentConfig(result.config, redact),
      ...(meta.issueUrl && { issueUrl: redact(meta.issueUrl) }),
    },
  };
}

export function agentStepRecord(
  step: AgentStep,
  redact: (text: string) => string,
): StepRecord {
  return {
    idx: step.round,
    type: "agent_round",
    text: redact(step.text),
    toolCalls: step.toolCalls.map((call) => redactJson(call, redact)),
    toolResults: step.toolResults.map((result) => redactJson(result, redact)),
    tokensIn: step.tokens.input,
    tokensOut: step.tokens.output,
    content: {
      cumulativeInput: step.tokens.cumulativeInput,
      cumulativeOutput: step.tokens.cumulativeOutput,
    },
  };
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
    redactVerdict(verdict, redact),
    agentRunMeta(result, meta, redact),
  );

  try {
    const steps = result.steps.map((step) => agentStepRecord(step, redact));
    await db.recordSteps(runId, steps);
  } catch (error) {
    onStepError(
      `Could not record steps for run ${redact(runId)}: ${safeReason(error, redact)}`,
    );
  }
  return runId;
}
