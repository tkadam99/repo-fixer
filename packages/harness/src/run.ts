import type { RunFailure, RunResult } from "@repo-fixer/core";
import { runInSandbox } from "./sandbox.js";
import type { SandboxResult } from "./sandbox.js";
import type { LoadedTask } from "./task.js";
import { prepareWorkspace } from "./workspace.js";

export interface RunTaskOptions {
  sandbox?: typeof runInSandbox;
  prepare?: typeof prepareWorkspace;
  tmpRoot?: string;
  timeoutMs?: number;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  containerLabel?: string;
  maxOutputChars?: number;
}

export type TaskRunResult = RunResult;

const sandboxDefaults = {
  timeoutMs: 60_000,
  memoryMb: 256,
  cpus: 1,
  pidsLimit: 64,
  maxOutputChars: 4_000,
};

export function targetCommand(task: LoadedTask): string[] {
  if (task.language === "javascript") {
    throw new Error("JavaScript target selection is not implemented yet");
  }
  return [...task.testCommand, task.targetTest];
}

function classify(result: SandboxResult) {
  if (result.timedOut) return "timeout";
  switch (result.exitCode) {
    case 0:
      return "passed";
    case 1:
      return "failed";
    case 5:
      return "no_tests";
    default:
      return "error";
  }
}

type Outcome = ReturnType<typeof classify>;

function failureReason(
  target: Outcome,
  suite: Outcome | undefined,
): RunFailure | undefined {
  if (target === "timeout" || suite === "timeout") return "timeout";
  if (target === "error" || suite === "error") return "error";
  if (target === "no_tests" || suite === "no_tests") return "no_tests";
  if (target === "failed") return "target_failed";
  if (suite === "failed") return "suite_failed";
}

function outputTail({ stdout, stderr }: SandboxResult, limit: number): string {
  const output = stdout + stderr;
  return output.slice(Math.max(0, output.length - limit));
}

async function sandboxWorkspaceSuite(
  task: LoadedTask,
  workspaceDir: string,
  { tmpRoot }: Pick<RunTaskOptions, "tmpRoot"> = {},
): Promise<SandboxResult> {
  const snapshot = await prepareWorkspace(task, "", {
    sourceDir: workspaceDir,
    tmpRoot,
  });
  try {
    return await runInSandbox({
      ...sandboxDefaults,
      workspaceDir: snapshot.workspaceDir,
      language: task.language,
      command: task.testCommand,
      captureTail: true,
    });
  } finally {
    await snapshot.cleanup();
  }
}

export async function runWorkspaceSuite(
  task: LoadedTask,
  workspaceDir: string,
  options: Pick<RunTaskOptions, "tmpRoot"> = {},
): Promise<string> {
  const result = await sandboxWorkspaceSuite(task, workspaceDir, options);
  const outcome = classify(result);
  if (outcome === "error") throw new Error("Test suite could not run.");
  const output = result.stdout + result.stderr;
  if (outcome === "timeout")
    return [output, "Test suite timed out."].filter(Boolean).join("\n");
  return output;
}

export async function verifyWorkspaceSuite(
  task: LoadedTask,
  workspaceDir: string,
  options: Pick<RunTaskOptions, "tmpRoot"> = {},
): Promise<RunResult> {
  const result = await sandboxWorkspaceSuite(task, workspaceDir, options);
  const outcome = classify(result);
  const suitePassed = outcome === "passed";
  return {
    taskId: task.id,
    resolved: suitePassed,
    targetPassed: false,
    suitePassed,
    patchApplied: true,
    patchTouchedTests: false,
    durationMs: result.durationMs,
    output: outputTail(result, sandboxDefaults.maxOutputChars),
    ...(!suitePassed && {
      failure: outcome === "failed" ? "suite_failed" : outcome,
    }),
  };
}

export async function runTask(
  task: LoadedTask,
  patch: string,
  {
    sandbox = runInSandbox,
    prepare = prepareWorkspace,
    tmpRoot,
    timeoutMs = sandboxDefaults.timeoutMs,
    memoryMb = sandboxDefaults.memoryMb,
    cpus = sandboxDefaults.cpus,
    pidsLimit = sandboxDefaults.pidsLimit,
    containerLabel,
    maxOutputChars = sandboxDefaults.maxOutputChars,
  }: RunTaskOptions = {},
): Promise<TaskRunResult> {
  const command = targetCommand(task);
  const workspace = await prepare(task, patch, { tmpRoot });
  try {
    const patchTouchedTests = workspace.touchedRestoredPaths.length > 0;
    if (!workspace.applied) {
      const applyError = workspace.applyError ?? "Patch did not apply";
      return {
        taskId: task.id,
        resolved: false,
        targetPassed: false,
        suitePassed: false,
        failure: "patch_failed",
        patchApplied: false,
        patchTouchedTests,
        applyError,
        durationMs: 0,
        output: applyError,
      };
    }

    const limits = {
      workspaceDir: workspace.workspaceDir,
      language: task.language,
      timeoutMs,
      memoryMb,
      cpus,
      pidsLimit,
      ...(containerLabel === undefined ? {} : { containerLabel }),
      maxOutputChars,
    };
    const target = await sandbox({ ...limits, command });
    const suite = target.timedOut
      ? undefined
      : await sandbox({ ...limits, command: task.testCommand });
    const targetOutcome = classify(target);
    const suiteOutcome = suite && classify(suite);
    const targetPassed = targetOutcome === "passed";
    const suitePassed = suiteOutcome === "passed";
    return {
      taskId: task.id,
      resolved: targetPassed && suitePassed,
      targetPassed,
      suitePassed,
      failure: failureReason(targetOutcome, suiteOutcome),
      patchApplied: true,
      patchTouchedTests,
      durationMs: target.durationMs + (suite?.durationMs ?? 0),
      output: `== target ==\n${outputTail(target, maxOutputChars)}\n== suite ==\n${suite ? outputTail(suite, maxOutputChars) : "(skipped: target timed out)"}`,
    };
  } finally {
    await workspace.cleanup();
  }
}
