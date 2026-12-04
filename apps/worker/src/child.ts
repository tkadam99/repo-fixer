import { spawn } from "node:child_process";
import { join } from "node:path";
import type { RequestOptions, RequestResult } from "./worker.js";

const outputLimit = 64 * 1024;
const timeoutMs = 15 * 60 * 1_000;

export function agentArgs(root: string, request: RequestOptions): string[] {
  return [
    "--env-file=" + join(root, ".env"),
    join(root, "packages", "agent", "dist", "bin.js"),
    "run",
    "--task",
    request.taskId,
    "--prompt",
    request.prompt,
    "--max-rounds",
    String(request.maxRounds),
    "--namespace",
    "dashboard",
    "--live",
    "--json",
    ...(request.runTests ? ["--run-tests"] : []),
    ...(request.roundWarning ? ["--round-warning"] : []),
    ...(request.tools === "mcp" ? ["--tools", "mcp"] : []),
  ];
}

function summaryRunId(stdout: string, taskId: string): string | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    try {
      const summary: unknown = JSON.parse(line);
      if (
        summary &&
        typeof summary === "object" &&
        "taskId" in summary &&
        summary.taskId === taskId &&
        "runId" in summary &&
        typeof summary.runId === "string" &&
        summary.runId.length === 36 &&
        /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
          summary.runId,
        )
      ) {
        return summary.runId;
      }
    } catch {
      // A non-JSON line or a truncated line is not a run summary.
    }
  }
}

function capture(stream: NodeJS.ReadableStream): () => string {
  let tail = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    const next = chunk.subarray(-outputLimit);
    tail = Buffer.concat([
      tail.subarray(Math.max(0, tail.length + next.length - outputLimit)),
      next,
    ]);
  });
  return () => tail.toString("utf8");
}

export function runAgentChild(
  root: string,
  request: RequestOptions,
  signal: AbortSignal,
  spawnChild: typeof spawn = spawn,
): Promise<RequestResult> {
  if (signal.aborted)
    return Promise.resolve({ status: "error", error: "worker stopped" });
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, agentArgs(root, request), {
      cwd: root,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = capture(child.stdout);
    capture(child.stderr);
    let error: string | undefined;
    const stop = (reason: string) => {
      if (error) return;
      error = reason;
      child.kill("SIGKILL");
    };
    const abort = () => stop("worker stopped");
    const timer = setTimeout(() => stop("agent timed out"), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    child.on("error", () => {
      error ??= "could not run agent";
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      const runId = summaryRunId(stdout(), request.taskId);
      if (error) resolve({ status: "error", runId, error });
      else if (code !== 0 && code !== 1)
        resolve({ status: "error", runId, error: "agent run failed" });
      else if (!runId)
        resolve({ status: "error", error: "agent did not report a run id" });
      else resolve({ status: "done", runId });
    });
  });
}
