import { readdir, readFile } from "node:fs/promises";
import { runWorkspaceSuite } from "@repo-fixer/harness";
import type { LoadedTask } from "@repo-fixer/harness";
import type { LlmClient, Message, ToolCall } from "@repo-fixer/llm";
import type { RepoRetrievalOptions, RepoRetriever } from "@repo-fixer/retrieval";
import { defaultPrompt } from "./prompts.js";
import { startSession } from "./session.js";
import type { Session } from "./session.js";
import { createToolbox, type ToolResult } from "@repo-fixer/tools";
import { createMcpToolbox } from "./mcp-tools.js";
import { withRetrievalTool } from "./retrieval-tool.js";

export type StopReason =
  "submitted" | "no_tool_calls" | "round_limit" | "tool_errors" | "llm_error";

export interface RecordedToolResult {
  toolCallId: string;
  name: string;
  content: string;
  isError: boolean;
}

export interface AgentStep {
  round: number;
  text: string;
  toolCalls: ToolCall[];
  toolResults: RecordedToolResult[];
  tokens: {
    input: number;
    output: number;
    cumulativeInput: number;
    cumulativeOutput: number;
  };
}

export interface AgentOptions {
  task: LoadedTask;
  llm: LlmClient;
  startSession?: typeof startSession;
  prompt?: { version: string; text: string };
  maxRounds?: number; // default 12
  maxConsecutiveToolErrors?: number; // default 6
  roundWarning?: boolean;
  runTests?: boolean;
  toolMode?: "direct" | "mcp";
  protectedPaths?: readonly string[];
  tmpRoot?: string;
  onStep?: (step: AgentStep) => void | Promise<void>;
  retrieval?: Omit<RepoRetrievalOptions, "repo">;
  openRetrieval?: (options: RepoRetrievalOptions) => Promise<RepoRetriever>;
}

export interface AgentResult {
  patch: string;
  stopReason: StopReason;
  rounds: number;
  tokensIn: number;
  tokensOut: number;
  modelCalls: number; // non-cached calls
  cachedCalls: number;
  steps: AgentStep[];
  promptVersion: string;
  config: {
    maxRounds: number;
    maxConsecutiveToolErrors: number;
    roundWarning: boolean;
    runTests: boolean;
    toolMode: "direct" | "mcp";
    retrieval?: { enabled: true; chunker: "ast" | "naive"; corpus: string };
  };
  errorMessage?: string;
  stepWarning?: string;
}

const DEFAULT_MAX_ROUNDS = 12;
const DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS = 6;
const DEFAULT_MAX_TOOL_RESULT_CHARS = 500;
const IGNORED_TOP_LEVEL = new Set(["__pycache__", ".pytest_cache", ".git"]);

function truncateForStep(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 14))}[...truncated]`;
}

function redactError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const redacted = singleLine.replace(
    /(?:sk-|AIza|Bearer\s+)[A-Za-z0-9._-]{8,}/g,
    "[redacted]",
  );
  return redacted.slice(0, 200) || "LLM request failed";
}

async function listTopLevel(workspaceDir: string): Promise<string[]> {
  try {
    const entries = await readdir(workspaceDir, { withFileTypes: true });
    return entries
      .filter((entry) => !IGNORED_TOP_LEVEL.has(entry.name))
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

function buildInitialUserMessage(
  issueText: string,
  task: LoadedTask,
  topLevel: string[],
): string {
  const lines: string[] = [];
  if (task.language) {
    lines.push(`Language: ${task.language}`);
  }
  if (topLevel.length > 0) {
    lines.push(`Top-level files: ${topLevel.join(", ")}`);
  }
  lines.push("", issueText.trim());
  return lines.join("\n").trim();
}

export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const {
    task,
    llm,
    startSession: openSession = startSession,
    prompt = defaultPrompt,
    maxRounds = DEFAULT_MAX_ROUNDS,
    maxConsecutiveToolErrors = DEFAULT_MAX_CONSECUTIVE_TOOL_ERRORS,
    roundWarning = false,
    runTests = false,
    toolMode = "direct",
    tmpRoot,
    onStep,
  } = options;

  let session: Session | undefined;
  let mcpToolbox: Awaited<ReturnType<typeof createMcpToolbox>> | undefined;
  let retrieval: RepoRetriever | undefined;
  try {
    if (options.retrieval) {
      const open =
        options.openRetrieval ??
        (await import("@repo-fixer/retrieval")).openRepoRetrieval;
      retrieval = await open({ ...options.retrieval, repo: task.id });
    }
    session = await openSession(task, { tmpRoot });
    const { workspaceDir } = session;
    const toolOptions = {
      workspaceDir,
      protectedPaths: options.protectedPaths ?? task.restorePaths,
    };
    const runSuite = runTests
      ? () => runWorkspaceSuite(task, workspaceDir, { tmpRoot })
      : undefined;
    const baseToolbox =
      toolMode === "mcp"
        ? (mcpToolbox = await createMcpToolbox({
            ...toolOptions,
            extraTools: runSuite,
          }))
        : createToolbox({ ...toolOptions, runTests: runSuite });
    const toolbox = retrieval
      ? withRetrievalTool(baseToolbox, retrieval)
      : baseToolbox;

    const [issueText, topLevel] = await Promise.all([
      readFile(task.issuePath, "utf8"),
      listTopLevel(session.workspaceDir),
    ]);

    const messages: Message[] = [
      { role: "system", content: prompt.text },
      {
        role: "user",
        content: buildInitialUserMessage(issueText, task, topLevel),
      },
    ];

    const steps: AgentStep[] = [];
    let stopReason: StopReason = "round_limit";
    let errorMessage: string | undefined;
    let rounds = 0;
    let modelCalls = 0;
    let cachedCalls = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let consecutiveToolErrors = 0;
    let stepRecordingFailed = false as boolean;

    async function notifyStep(step: AgentStep) {
      try {
        await onStep?.(step);
      } catch {
        stepRecordingFailed = true;
      }
    }

    for (let round = 1; round <= maxRounds; round++) {
      let response: Awaited<ReturnType<LlmClient["complete"]>>;
      try {
        // Leave temperature unset so the client default (0) and cache key stay intact.
        response = await llm.complete({
          messages,
          tools: toolbox.definitions,
        });
      } catch (err) {
        stopReason = "llm_error";
        errorMessage = redactError(err);
        break;
      }

      rounds += 1;
      if (response.cached) cachedCalls += 1;
      else modelCalls += 1;
      const roundIn = response.usage.inputTokens;
      const roundOut = response.usage.outputTokens;
      tokensIn += roundIn;
      tokensOut += roundOut;

      const { text, toolCalls } = response;

      // Store toolCalls verbatim (including extraContent) so multi-turn providers stay valid.
      messages.push({
        role: "assistant",
        content: text,
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        steps.push({
          round,
          text,
          toolCalls: [],
          toolResults: [],
          tokens: {
            input: roundIn,
            output: roundOut,
            cumulativeInput: tokensIn,
            cumulativeOutput: tokensOut,
          },
        });
        if (onStep) await notifyStep(steps[steps.length - 1]);
        stopReason = "no_tool_calls";
        break;
      }

      const recordedResults: RecordedToolResult[] = [];
      let submitted = false;
      let hitErrorCutoff = false;

      for (const call of toolCalls) {
        const result: ToolResult = submitted
          ? { content: "Not executed: already submitted.", isError: false }
          : await toolbox.execute(call);
        messages.push({
          role: "tool",
          toolCallId: call.id,
          content: result.content,
        });

        recordedResults.push({
          toolCallId: call.id,
          name: call.name,
          content: truncateForStep(
            result.content,
            DEFAULT_MAX_TOOL_RESULT_CHARS,
          ),
          isError: result.isError,
        });

        if (submitted) continue;
        if (result.isError) {
          consecutiveToolErrors += 1;
          if (consecutiveToolErrors >= maxConsecutiveToolErrors) {
            hitErrorCutoff = true;
            break;
          }
        } else {
          consecutiveToolErrors = 0;
        }

        if (result.submitted !== undefined) {
          submitted = true;
        }
      }

      steps.push({
        round,
        text,
        toolCalls,
        toolResults: recordedResults,
        tokens: {
          input: roundIn,
          output: roundOut,
          cumulativeInput: tokensIn,
          cumulativeOutput: tokensOut,
        },
      });
      if (onStep) await notifyStep(steps[steps.length - 1]);

      if (submitted) {
        stopReason = "submitted";
        break;
      }

      if (hitErrorCutoff) {
        stopReason = "tool_errors";
        errorMessage = `Stopped after ${maxConsecutiveToolErrors} consecutive tool errors`;
        break;
      }
      if (roundWarning && maxRounds >= 2 && round === maxRounds - 1) {
        messages.push({
          role: "user",
          content: "You have one round left. Make your edit and call submit.",
        });
      }
    }

    const patch = await session.diff();
    return {
      patch,
      stopReason,
      rounds,
      tokensIn,
      tokensOut,
      modelCalls,
      cachedCalls,
      steps,
      promptVersion: prompt.version,
      config: {
        maxRounds,
        maxConsecutiveToolErrors,
        roundWarning,
        runTests,
        toolMode,
        ...(options.retrieval && {
          retrieval: { enabled: true as const, ...options.retrieval },
        }),
      },
      ...(errorMessage ? { errorMessage } : {}),
      ...(stepRecordingFailed
        ? { stepWarning: "One or more live steps could not be recorded." }
        : {}),
    };
  } finally {
    try {
      await mcpToolbox?.close();
    } finally {
      try {
        await session?.cleanup();
      } finally {
        await retrieval?.close();
      }
    }
  }
}
