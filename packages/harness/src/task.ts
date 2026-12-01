import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import type { TaskSpec } from "@repo-fixer/core";

export interface LoadedTask extends TaskSpec {
  repoDir: string;
  issuePath: string;
  referencePatchPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function readString(
  task: Record<string, unknown>,
  field: keyof TaskSpec,
): string {
  const value = task[field];
  if (!isString(value))
    throw new Error(`task.json: "${field}" must be a string`);
  return value;
}

function staysInside(repoDir: string, entry: string): boolean {
  if (
    isAbsolute(entry) ||
    win32.parse(entry).root ||
    entry.split(/[\\/]/).includes("..")
  ) {
    return false;
  }
  const fromRepo = relative(repoDir, resolve(repoDir, entry));
  return (
    fromRepo !== "" &&
    !isAbsolute(fromRepo) &&
    fromRepo !== ".." &&
    !fromRepo.startsWith(`..${sep}`)
  );
}

export async function loadTask(taskDir: string): Promise<LoadedTask> {
  const directory = resolve(taskDir);
  let source: string;
  try {
    source = await readFile(resolve(directory, "task.json"), "utf8");
  } catch (cause) {
    const message =
      isRecord(cause) && cause.code === "ENOENT"
        ? "file is missing"
        : "could not read file";
    throw new Error(`task.json: ${message}`, { cause });
  }

  const task: unknown = JSON.parse(source);
  if (!isRecord(task)) throw new Error("task.json: must be an object");

  const id = readString(task, "id");
  const language = readString(task, "language");
  if (language !== "python" && language !== "javascript") {
    throw new Error('task.json: "language" must be python or javascript');
  }
  const category = readString(task, "category");
  const difficulty = readString(task, "difficulty");
  if (
    difficulty !== "easy" &&
    difficulty !== "medium" &&
    difficulty !== "hard"
  ) {
    throw new Error('task.json: "difficulty" must be easy, medium, or hard');
  }
  const split = readString(task, "split");
  if (split !== "dev" && split !== "heldout") {
    throw new Error('task.json: "split" must be dev or heldout');
  }
  const { testCommand, restorePaths } = task;
  if (!isStringArray(testCommand) || testCommand.length === 0) {
    throw new Error(
      'task.json: "testCommand" must be a non-empty array of strings',
    );
  }
  const targetTest = readString(task, "targetTest");
  if (!isStringArray(restorePaths)) {
    throw new Error('task.json: "restorePaths" must be an array of strings');
  }
  if (restorePaths.length === 0) {
    throw new Error(
      'task.json: "restorePaths" must contain at least one entry',
    );
  }

  const repoDir = resolve(directory, "repo");
  if (!restorePaths.every((entry) => staysInside(repoDir, entry))) {
    throw new Error(
      'task.json: "restorePaths" entries must be relative to repo/, cannot be the repo root, and cannot contain ".." segments',
    );
  }
  if (basename(directory) !== id) {
    throw new Error('task.json: "id" must match the task folder name');
  }
  const issuePath = resolve(directory, "issue.md");
  const repo = await stat(repoDir).catch(() => undefined);
  if (!repo?.isDirectory()) throw new Error("repo/: expected a directory");
  const issue = await stat(issuePath).catch(() => undefined);
  if (!issue?.isFile()) throw new Error("issue.md: expected a file");
  for (const entry of restorePaths) {
    const path = await stat(resolve(repoDir, entry)).catch(() => undefined);
    if (!path) {
      throw new Error(
        `task.json: "restorePaths" entry "${entry}" does not exist in repo/`,
      );
    }
  }

  return {
    id,
    language,
    category,
    difficulty,
    split,
    testCommand,
    targetTest,
    restorePaths,
    repoDir,
    issuePath,
    referencePatchPath: resolve(directory, "reference.patch"),
  };
}
