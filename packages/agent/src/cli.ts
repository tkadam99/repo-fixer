import { readdir as readDirectory } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { RunResult } from "@repo-fixer/core";
import { createDatabase, loadTask, runTask } from "@repo-fixer/harness";
import type { Database, LoadedTask } from "@repo-fixer/harness";
import { createClient } from "@repo-fixer/llm";
import type { LlmClient } from "@repo-fixer/llm";
import { runAgent } from "./agent.js";
import type { AgentResult, AgentStep } from "./agent.js";
import { fixIssueUsage, runFixIssue } from "./fix-issue.js";
import { getPrompt } from "./prompts.js";
import {
  agentRunMeta,
  agentStepRecord,
  recordAgentRun,
  redactAgentConfig,
  redactVerdict,
} from "./record.js";
import { createRedactor, redactTask, safeReason } from "./redact.js";

export interface CliDeps {
  loadTask?: typeof loadTask;
  runAgent?: typeof runAgent;
  runTask?: typeof runTask;
  createClient?: typeof createClient;
  createDatabase?: typeof createDatabase;
  readdir?: (
    path: string,
    options: { withFileTypes: true },
  ) => Promise<{ name: string; isDirectory(): boolean }[]>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const bench = fileURLToPath(new URL("../../../bench/tasks/", import.meta.url));
const retrievalUsage =
  "[--retrieval [--retrieval-chunker naive|ast] [--retrieval-corpus <name>]]";
const usage = [
  `Usage: agent run --task <id> [--prompt v1|v2|v3|v4] [--round-warning] [--run-tests] [--tools direct|mcp] [--max-rounds N] [--namespace X] [--no-db] [--live] [--allow-held-out] [--json] ${retrievalUsage}`,
  `       agent run-dev [--prompt v1|v2|v3|v4] [--round-warning] [--run-tests] [--tools direct|mcp] [--namespace X] [--no-db] [--json] ${retrievalUsage}`,
  fixIssueUsage,
].join("\n");

function parseCommand(args: string[]) {
  const [command, ...flags] = args;
  if (command !== "run" && command !== "run-dev")
    throw new Error("Expected run or run-dev.");
  const shared = {
    prompt: { type: "string" },
    "round-warning": { type: "boolean" },
    "run-tests": { type: "boolean" },
    retrieval: { type: "boolean" },
    "retrieval-chunker": { type: "string" },
    "retrieval-corpus": { type: "string" },
    tools: { type: "string" },
    namespace: { type: "string" },
    "no-db": { type: "boolean" },
    json: { type: "boolean" },
  } as const;
  const singleTask = {
    task: { type: "string" },
    "max-rounds": { type: "string" },
    "allow-held-out": { type: "boolean" },
    live: { type: "boolean" },
  } as const;
  const { values } = parseArgs({
    args: flags,
    options: { ...shared, ...singleTask },
  });
  const taskId = values.task;
  if (
    command === "run-dev" &&
    (taskId !== undefined ||
      values["max-rounds"] !== undefined ||
      values["allow-held-out"] !== undefined ||
      values.live !== undefined)
  ) {
    throw new Error("Single-task flags are only available with run.");
  }
  if (values.live && values["no-db"])
    throw new Error(
      "--live requires database recording and cannot be used with --no-db.",
    );
  if (
    command === "run" &&
    (!taskId ||
      taskId !== taskId.trim() ||
      taskId.endsWith(".") ||
      /[/:\\\0]/.test(taskId))
  ) {
    throw new Error("--task must be a task folder id.");
  }
  const rounds = values["max-rounds"] ?? "12";
  const maxRounds = Number(rounds);
  if (
    !/^\d+$/.test(rounds) ||
    !Number.isSafeInteger(maxRounds) ||
    maxRounds < 1
  ) {
    throw new Error("--max-rounds must be a positive integer.");
  }
  const tools = values.tools ?? "direct";
  if (tools !== "direct" && tools !== "mcp")
    throw new Error("--tools must be direct or mcp.");
  const toolMode: "direct" | "mcp" = tools;
  if (
    !values.retrieval &&
    (values["retrieval-chunker"] !== undefined ||
      values["retrieval-corpus"] !== undefined)
  )
    throw new Error(
      "--retrieval-chunker and --retrieval-corpus require --retrieval.",
    );
  const chunker = values["retrieval-chunker"] ?? "ast";
  if (chunker !== "naive" && chunker !== "ast")
    throw new Error("--retrieval-chunker must be naive or ast.");
  const corpus = (values["retrieval-corpus"] ?? "benchmark").trim();
  if (!corpus) throw new Error("--retrieval-corpus must be non-empty.");
  const prompt = getPrompt(values.prompt ?? "v1");
  if (prompt.version === "v4" && !values.retrieval)
    throw new Error("--prompt v4 requires --retrieval.");
  return {
    taskId,
    maxRounds,
    prompt,
    roundWarning: values["round-warning"] ?? false,
    runTests: values["run-tests"] ?? false,
    toolMode,
    retrieval: values.retrieval ? ({ chunker, corpus } as const) : undefined,
    namespace: values.namespace ?? "agent",
    noDb: values["no-db"] ?? false,
    live: values.live ?? false,
    allowHeldOut: values["allow-held-out"] ?? false,
    json: values.json ?? false,
  };
}

function dailyLimit(): string {
  const value = Number(process.env.LLM_REQUESTS_PER_DAY?.trim() || "400");
  return Number.isSafeInteger(value) && value > 0 ? String(value) : "invalid";
}

function quotaGuard(tasks: number, maxRounds: number): string {
  return `Quota guard: planned tasks=${tasks} max rounds=${maxRounds} worst-case requests=${BigInt(tasks) * BigInt(maxRounds)} daily limit=${dailyLimit()}`;
}

export async function main(
  args: string[],
  {
    loadTask: load = loadTask,
    runAgent: run = runAgent,
    runTask: grade = runTask,
    createClient: makeClient = createClient,
    createDatabase: makeDatabase = createDatabase,
    readdir = readDirectory,
    stdout = (line) => {
      process.stdout.write(`${line}\n`);
    },
    stderr = (line) => {
      process.stderr.write(`${line}\n`);
    },
  }: CliDeps = {},
): Promise<number> {
  if (args[0] === "fix-issue") {
    return runFixIssue(args.slice(1), {
      run,
      makeClient,
      makeDatabase,
      stdout,
      stderr,
      quota: (rounds) => quotaGuard(1, rounds),
    });
  }
  const redact = createRedactor();
  const safeLine = (text: string) => redact(text).replace(/[\r\n]/g, " ");
  let options: ReturnType<typeof parseCommand>;
  try {
    options = parseCommand(args);
  } catch (error) {
    stderr(safeReason(error, redact));
    stderr(usage);
    return 2;
  }

  let db: Database | undefined;
  let exitCode = 0;
  const model = process.env.LLM_MODEL?.trim() ?? "";
  const {
    maxRounds, prompt, roundWarning, runTests, toolMode, namespace, retrieval,
  } = options;

  async function evaluate(task: LoadedTask, llm: LlmClient): Promise<number> {
    let result: AgentResult | undefined;
    let verdict: RunResult | undefined;
    let runId: string | undefined;
    let failed = false;
    const liveDb = options.live ? db : undefined;
    const initialMeta = {
      namespace: redact(namespace),
      model: redact(model),
      promptVersion: redact(prompt.version),
      config: {
        maxRounds, roundWarning, runTests, toolMode,
        ...(retrieval && {
          retrieval: { enabled: true, ...retrieval, corpus: redact(retrieval.corpus) },
        }),
      },
    };
    try {
      if (liveDb)
        runId = await liveDb.startRun(redactTask(task, redact), initialMeta);
      const liveRunId = runId;
      result = await run({
        task,
        llm,
        prompt,
        roundWarning,
        runTests,
        toolMode,
        maxRounds,
        ...(retrieval && { retrieval }),
        ...(liveDb &&
          liveRunId && {
            onStep: (step: AgentStep) =>
              liveDb.recordStep(liveRunId, agentStepRecord(step, redact)),
          }),
      });
      if (options.live && result.stepWarning)
        stderr(safeLine(result.stepWarning));
      if (result.stopReason === "llm_error") {
        stderr(`Model request failed for ${safeLine(task.id)}.`);
      }
      verdict = await grade(task, result.patch);
      if (verdict.failure === "error") {
        stderr(`Grader failed for ${safeLine(task.id)}.`);
      }
      if (liveDb && liveRunId) {
        const meta = agentRunMeta(result, { namespace, model }, redact);
        if (result.stopReason === "llm_error" || verdict.failure === "error") {
          const reason =
            result.stopReason === "llm_error"
              ? "Model request failed."
              : "Grader failed.";
          await liveDb.failRun(liveRunId, new Error(reason), meta);
        } else {
          await liveDb.finishRun(
            liveRunId,
            redactVerdict(verdict, redact),
            meta,
          );
        }
      } else if (db) {
        runId = await recordAgentRun(
          {
            db,
            onStepError: (message) => {
              failed = true;
              stderr(safeLine(message));
            },
          },
          task,
          verdict,
          result,
          { namespace, model },
        );
      }
    } catch (error) {
      failed = true;
      const reason = safeReason(error, redact);
      stderr(`${safeLine(task.id)} failed: ${reason}`);
      if (liveDb) {
        if (runId) {
          try {
            await liveDb.failRun(
              runId,
              new Error(reason),
              result
                ? agentRunMeta(result, { namespace, model }, redact)
                : initialMeta,
            );
          } catch (recordError) {
            stderr(
              `Could not record the error: ${safeReason(recordError, redact)}`,
            );
          }
        }
      } else if (db) {
        try {
          runId = await db.recordError(
            redactTask(task, redact),
            new Error(reason),
            {
              namespace: redact(namespace),
              model: redact(model),
              promptVersion: redact(prompt.version),
              ...(result && {
                patch: redact(result.patch),
                stopReason: result.stopReason,
                rounds: result.rounds,
                tokensIn: result.tokensIn,
                tokensOut: result.tokensOut,
                modelCalls: result.modelCalls,
                cachedCalls: result.cachedCalls,
                config: redactAgentConfig(result.config, redact),
              }),
              ...(!result && retrieval && { config: initialMeta.config }),
            },
          );
        } catch (recordError) {
          stderr(
            `Could not record the error: ${safeReason(recordError, redact)}`,
          );
        }
      }
    }

    const summary = {
      taskId: safeLine(task.id),
      stopReason: safeLine(result?.stopReason ?? "error"),
      resolved: verdict?.resolved ?? false,
      rounds: result?.rounds ?? 0,
      tokensIn: result?.tokensIn ?? 0,
      tokensOut: result?.tokensOut ?? 0,
      modelCalls: result?.modelCalls ?? 0,
      cachedCalls: result?.cachedCalls ?? 0,
      ...(runId !== undefined && { runId: safeLine(runId) }),
    };
    stdout(
      options.json
        ? JSON.stringify({
            ...summary,
            failure: verdict?.resolved ? null : (verdict?.failure ?? null),
            ...(result?.stopReason === "llm_error" && result.errorMessage !== undefined && {
              errorMessage: safeLine(result.errorMessage).slice(0, 200),
            }),
          })
        : `${summary.taskId} stop=${summary.stopReason} resolved=${summary.resolved} rounds=${summary.rounds} tokens=${summary.tokensIn} in/${summary.tokensOut} out model=${summary.modelCalls} cached=${summary.cachedCalls}${summary.runId ? ` run=${summary.runId}` : ""}`,
    );
    if (
      failed ||
      verdict?.failure === "error" ||
      result?.stopReason === "llm_error"
    )
      return 2;
    return summary.resolved ? 0 : 1;
  }

  try {
    const tasks: LoadedTask[] = [];
    if (options.taskId !== undefined) {
      const task = await load(join(bench, options.taskId));
      if (task.split !== "dev" && !options.allowHeldOut) {
        stderr(
          `Task ${safeLine(task.id)} is held out. Use --allow-held-out to run it.`,
        );
        return 2;
      }
      tasks.push(task);
    } else {
      const entries = await readdir(bench, { withFileTypes: true });
      for (const name of entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()) {
        try {
          const task = await load(join(bench, name));
          if (task.split === "dev") tasks.push(task);
        } catch (error) {
          exitCode = 2;
          stderr(
            `Could not load task ${safeLine(name)}: ${safeReason(error, redact)}`,
          );
        }
      }
      tasks.sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      );
    }

    const quotaOutput = options.json ? stderr : stdout;
    quotaOutput(quotaGuard(tasks.length, maxRounds));
    if (tasks.length > 0) {
      if (!options.noDb) db = makeDatabase();
      const llm = makeClient();
      for (const task of tasks) {
        exitCode = Math.max(exitCode, await evaluate(task, llm));
      }
    }
  } catch (error) {
    exitCode = 2;
    stderr(`Agent runner failed: ${safeReason(error, redact)}`);
  } finally {
    if (db) {
      try {
        await db.close();
      } catch (error) {
        exitCode = 2;
        stderr(`Could not close the database: ${safeReason(error, redact)}`);
      }
    }
  }
  return exitCode;
}
