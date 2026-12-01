import { readFile as fsReadFile, readdir as fsReaddir } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunResult } from "@repo-fixer/core";
import { createDatabase } from "./db.js";
import type { Database } from "./db.js";
import { runTask } from "./run.js";
import { loadTask } from "./task.js";
import type { LoadedTask } from "./task.js";

type ReadText = (path: string | 0, encoding: "utf8") => Promise<string>;

export interface CliDeps {
  loadTask?: typeof loadTask;
  runTask?: typeof runTask;
  createDatabase?: typeof createDatabase;
  readFile?: ReadText;
  readdir?: (
    path: string,
    options: { withFileTypes: true },
  ) => Promise<Pick<Dirent, "name" | "isDirectory">[]>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

type PatchSource = "patch-file" | "reference" | "no-op";
type PatchSelection =
  { source: "patch-file"; file: string } | { source: "reference" | "no-op" };
type Command = (
  | { kind: "run"; taskDir: string; patch: PatchSelection }
  | { kind: "run-all"; bench?: string; only: string[] }
) & {
  json: boolean;
  record: boolean;
  namespace: string;
};

const usage = [
  "Usage: harness run --task <dir> (--patch <file|-> | --reference | --no-op) [--namespace <name>] [--no-db] [--json]",
  "       harness run-all [--bench <dir>] [--only <task id>]... [--namespace <name>] [--no-db] [--json]",
].join("\n");

const sharedOptions = {
  namespace: { type: "string" },
  "no-db": { type: "boolean" },
  json: { type: "boolean" },
} as const;

function commandOptions(values: {
  namespace?: string;
  "no-db"?: boolean;
  json?: boolean;
}) {
  return {
    namespace: values.namespace ?? "harness-proof",
    record: !values["no-db"],
    json: values.json === true,
  };
}

function parseCommand(argv: string[]): Command {
  const [kind, ...args] = argv;
  if (kind === "run-all") {
    const { values } = parseArgs({
      args,
      options: {
        ...sharedOptions,
        bench: { type: "string" },
        only: { type: "string", multiple: true },
      },
    });
    return {
      kind,
      bench: values.bench,
      only: values.only ?? [],
      ...commandOptions(values),
    };
  }
  if (kind !== "run") throw new Error("Unknown command");

  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      ...sharedOptions,
      task: { type: "string" },
      patch: { type: "string" },
      reference: { type: "boolean" },
      "no-op": { type: "boolean" },
    },
  });
  const sources = tokens.filter(
    (token) =>
      token.kind === "option" &&
      ["patch", "reference", "no-op"].includes(token.name),
  );
  if (!values.task?.trim() || sources.length !== 1)
    throw new Error("A task and one patch source are required");
  const patch: PatchSelection =
    values.patch !== undefined
      ? { source: "patch-file", file: values.patch }
      : { source: values.reference ? "reference" : "no-op" };
  return { kind, taskDir: values.task, patch, ...commandOptions(values) };
}

async function readText(path: string | 0, encoding: "utf8"): Promise<string> {
  if (path !== 0) return fsReadFile(path, encoding);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString(encoding);
}

async function findBench(readFile: ReadText): Promise<string> {
  const cwd = process.cwd();
  let directory = cwd;
  while (true) {
    try {
      const manifest: unknown = JSON.parse(
        await readFile(join(directory, "package.json"), "utf8"),
      );
      if (
        manifest &&
        typeof manifest === "object" &&
        Object.hasOwn(manifest, "workspaces")
      ) {
        return join(directory, "bench", "tasks");
      }
    } catch {
      // Keep looking for the nearest workspace manifest.
    }
    const parent = dirname(directory);
    if (parent === directory) return join(cwd, "bench", "tasks");
    directory = parent;
  }
}

async function readPatch(
  task: LoadedTask,
  patch: PatchSelection,
  readFile: ReadText,
): Promise<string> {
  switch (patch.source) {
    case "no-op":
      return "";
    case "reference":
      return readFile(task.referencePatchPath, "utf8");
    case "patch-file":
      return readFile(patch.file === "-" ? 0 : patch.file, "utf8");
  }
}

function outputRedactor() {
  const url = process.env.DATABASE_URL;
  const secrets = [process.env.LLM_API_KEY, url];
  if (url) {
    try {
      const { password } = new URL(url);
      secrets.push(password, decodeURIComponent(password));
    } catch {
      /* No password to extract. */
    }
  }
  const values = secrets
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => b.length - a.length);
  return (value: string) => {
    const redacted = values.reduce(
      (text, secret) => text.replaceAll(secret, "[redacted]"),
      value,
    );
    return redacted
      .replace(/postgres(?:ql)?:\/\/[^\s"'<>]*/gi, "[redacted]")
      .replace(/[\r\n]/g, " ");
  };
}

const widths = [25, 11, 8, 14, 6, 6, 13, 9];

function tableRow(columns: string[]): string {
  return columns
    .map((column, index) =>
      column.slice(0, widths[index]).padEnd(widths[index]),
    )
    .join("  ")
    .trimEnd();
}

function displayVerdict(
  command: Command,
  stdout: (text: string) => void,
  taskId: string,
  source: PatchSource,
  result: RunResult,
) {
  const { resolved, failure, targetPassed, suitePassed, durationMs } = result;
  const patchTouchedTests = result.patchTouchedTests ?? false;
  if (command.json) {
    stdout(
      JSON.stringify({
        taskId,
        patchSource: source,
        resolved,
        failure: failure ?? null,
        targetPassed,
        suitePassed,
        patchTouchedTests,
        durationMs,
      }),
    );
  } else if (command.kind === "run-all") {
    stdout(
      tableRow([
        taskId,
        source,
        String(resolved),
        failure ?? "-",
        String(targetPassed),
        String(suitePassed),
        String(patchTouchedTests),
        String(durationMs),
      ]),
    );
  } else {
    stdout(
      [
        `task: ${taskId}`,
        `patch source: ${source}`,
        `resolved: ${resolved}`,
        `failure: ${failure ?? "none"}`,
        `target passed: ${targetPassed}`,
        `suite passed: ${suitePassed}`,
        `patch touched tests: ${patchTouchedTests}`,
        `duration: ${durationMs} ms`,
      ].join("\n"),
    );
  }
}

export async function main(
  argv: string[],
  {
    loadTask: load = loadTask,
    runTask: run = runTask,
    createDatabase: create = createDatabase,
    readFile = readText,
    readdir = fsReaddir,
    stdout = (text) => {
      process.stdout.write(`${text}\n`);
    },
    stderr = (text) => {
      process.stderr.write(`${text}\n`);
    },
  }: CliDeps = {},
): Promise<number> {
  let command: Command;
  try {
    command = parseCommand(argv);
  } catch {
    stderr(usage);
    return 2;
  }

  const redact = outputRedactor();
  let database: Database | undefined;
  let databaseUnavailable = false;
  let infrastructureFailed = false;
  const unexpected: string[] = [];

  function safeReason(error: unknown): string {
    if (!(error instanceof Error)) return "Unknown error";
    return redact(`${error.name}: ${error.message}`)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
  }

  function infrastructureError(message: string) {
    infrastructureFailed = true;
    stderr(message);
  }

  async function loadForRun(directory: string, name: string) {
    try {
      return await load(directory);
    } catch (error) {
      const message = `Could not load task ${redact(name)}`;
      infrastructureError(`${message}: ${safeReason(error)}`);
      unexpected.push(message);
      return undefined;
    }
  }

  async function record(action: (db: Database) => Promise<string>) {
    if (!command.record || databaseUnavailable) return;
    try {
      database ??= create();
      const id = await action(database);
      const write =
        command.json || command.kind === "run-all" ? stderr : stdout;
      write(`run id: ${redact(id)}`);
    } catch (error) {
      databaseUnavailable = database === undefined;
      infrastructureError(
        `Could not record the run in Postgres: ${safeReason(error)}`,
      );
    }
  }

  async function attempt(task: LoadedTask, patch: string, source: PatchSource) {
    const taskId = redact(task.id);
    const meta = { patch, namespace: command.namespace, promptVersion: source };
    let result: RunResult;
    try {
      result = await run(task, patch);
    } catch (error) {
      const message = `${taskId} ${source} could not run`;
      infrastructureError(`${message}: ${safeReason(error)}`);
      if (command.json)
        stdout(
          JSON.stringify({
            taskId,
            patchSource: source,
            resolved: null,
            failure: "error",
          }),
        );
      unexpected.push(message);
      await record((db) => db.recordError(task, error, meta));
      return undefined;
    }
    displayVerdict(command, stdout, taskId, source, result);
    if (command.kind === "run" && result.failure === "error") {
      const message = `${taskId} ${source} could not complete the test run`;
      infrastructureError(message);
      unexpected.push(message);
    }
    await record((db) => db.recordRun(task, result, meta));
    return result;
  }

  let exitCode = 2;
  try {
    if (command.kind === "run") {
      const task = await loadForRun(
        command.taskDir,
        basename(resolve(command.taskDir)),
      );
      if (!task) return 2;
      let patch: string;
      try {
        patch = await readPatch(task, command.patch, readFile);
      } catch {
        stderr(`Could not read the patch.\n${usage}`);
        return 2;
      }
      const result = await attempt(task, patch, command.patch.source);
      exitCode = result?.resolved ? 0 : 1;
    } else {
      const bench = command.bench
        ? resolve(command.bench)
        : await findBench(readFile);
      const entries = await readdir(bench, { withFileTypes: true });
      const directories = new Set(
        entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name),
      );
      const unknown = command.only.find((id) => !directories.has(id));
      if (unknown !== undefined) {
        stderr(`Unknown task id "${redact(unknown)}".\n${usage}`);
        return 2;
      }
      const taskDirs = [
        ...(command.only.length ? new Set(command.only) : directories),
      ].sort();
      if (!command.json)
        stdout(
          tableRow([
            "task",
            "patch",
            "resolved",
            "failure",
            "target",
            "suite",
            "touched tests",
            "ms",
          ]),
        );
      if (!taskDirs.length) unexpected.push("no task directories found");
      for (const name of taskDirs) {
        const task = await loadForRun(join(bench, name), name);
        if (!task) continue;
        const taskId = redact(task.id);
        const baseline = await attempt(task, "", "no-op");
        if (
          baseline &&
          (baseline.resolved !== false ||
            baseline.failure !== "target_failed" ||
            baseline.targetPassed !== false)
        ) {
          const outcome = baseline.resolved
            ? "resolved"
            : (baseline.failure ?? "unknown");
          unexpected.push(
            `${taskId} no-op did not fail the target test (${outcome})`,
          );
        }
        let patch: string;
        try {
          patch = await readPatch(task, { source: "reference" }, readFile);
        } catch {
          const message = `Could not read reference patch for ${taskId}`;
          infrastructureError(message);
          unexpected.push(message);
          continue;
        }
        const reference = await attempt(task, patch, "reference");
        if (reference && reference.resolved !== true) {
          unexpected.push(`${taskId} reference did not resolve`);
        } else if (reference && reference.patchTouchedTests !== false) {
          unexpected.push(`${taskId} reference patch touches protected paths`);
        }
      }
      exitCode = unexpected.length ? 1 : 0;
    }
  } catch {
    const message =
      command.kind === "run"
        ? "Could not load or run the task."
        : "Could not read or run the benchmark tasks.";
    infrastructureError(message);
    unexpected.push(message);
  } finally {
    if (database) {
      try {
        await database.close();
      } catch (error) {
        infrastructureError(
          `Could not close the database connection: ${safeReason(error)}`,
        );
      }
    }
  }

  if (command.kind === "run-all") {
    if (infrastructureFailed && !unexpected.length)
      unexpected.push("an infrastructure error occurred");
    if (command.json) {
      if (unexpected.length)
        stderr(`harness check: FAIL - ${unexpected.join(", ")}`);
    } else {
      stdout(
        unexpected.length
          ? `harness check: FAIL - ${unexpected.join(", ")}`
          : "harness check: PASS",
      );
    }
  }
  return infrastructureFailed ? 2 : exitCode;
}
