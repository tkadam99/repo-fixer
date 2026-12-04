import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import type { RunResult } from "@repo-fixer/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { main } from "../src/cli.js";
import type { CliDeps } from "../src/cli.js";
import type { Database, LoadedTask } from "../src/index.js";

const single = ["run", "--task", "example"];
const batch = ["run-all", "--bench", "fixtures"];

function fixture(directory: string): LoadedTask {
  return {
    id: basename(directory),
    language: "python",
    category: "example",
    difficulty: "easy",
    split: "dev",
    testCommand: ["pytest"],
    targetTest: "tests/test_example.py::test_example",
    restorePaths: ["tests"],
    repoDir: resolve(directory, "repo"),
    issuePath: resolve(directory, "issue.md"),
    referencePatchPath: resolve(directory, "reference.patch"),
  };
}

function verdict(
  taskId: string,
  resolved: boolean,
  failure: RunResult["failure"] = resolved ? undefined : "target_failed",
): RunResult {
  return {
    taskId,
    resolved,
    failure,
    targetPassed: resolved,
    suitePassed: resolved,
    patchTouchedTests: false,
    durationMs: 10,
    output: "sandbox output",
  };
}

function scripted() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const order: string[] = [];
  const database = {
    upsertTask: vi.fn<Database["upsertTask"]>(),
    recordRun: vi.fn<Database["recordRun"]>(async () => {
      order.push("record");
      return "recorded-id";
    }),
    recordError: vi.fn<Database["recordError"]>().mockResolvedValue("error-id"),
    recordSteps: vi.fn<Database["recordSteps"]>(),
    startRun: vi.fn<Database["startRun"]>(),
    recordStep: vi.fn<Database["recordStep"]>(),
    finishRun: vi.fn<Database["finishRun"]>(),
    failRun: vi.fn<Database["failRun"]>(),
    getRun: vi.fn<Database["getRun"]>(),
    close: vi.fn<Database["close"]>().mockResolvedValue(undefined),
  };
  const deps = {
    loadTask: vi.fn<NonNullable<CliDeps["loadTask"]>>(async (dir) =>
      fixture(dir),
    ),
    runTask: vi.fn<NonNullable<CliDeps["runTask"]>>(async (task, patch) =>
      verdict(task.id, Boolean(patch)),
    ),
    createDatabase: vi.fn<NonNullable<CliDeps["createDatabase"]>>(
      () => database,
    ),
    readFile: vi
      .fn<NonNullable<CliDeps["readFile"]>>()
      .mockResolvedValue("patch contents"),
    readdir: vi.fn<NonNullable<CliDeps["readdir"]>>().mockResolvedValue([
      { name: "beta", isDirectory: () => true },
      { name: "ignored.txt", isDirectory: () => false },
      { name: "alpha", isDirectory: () => true },
    ]),
    stdout(text: string) {
      order.push("print");
      stdout.push(text);
    },
    stderr: (text: string) => {
      stderr.push(text);
    },
  };
  return { deps, stdout, stderr, order, database };
}

test.each([
  [true, undefined, 0],
  [false, "target_failed", 1],
  [false, "suite_failed", 1],
  [false, "patch_failed", 1],
  [false, "no_tests", 1],
  [false, "timeout", 1],
  [false, "error", 2],
] as const)(
  "maps resolved=%s and failure=%s to exit %s",
  async (resolved, failure, code) => {
    const { deps, stdout } = scripted();
    deps.runTask.mockResolvedValue(verdict("example", resolved, failure));
    expect(await main([...single, "--no-op", "--no-db"], deps)).toBe(code);
    expect(stdout.join("\n")).toContain(`resolved: ${resolved}`);
    expect(deps.createDatabase).not.toHaveBeenCalled();
  },
);

test.for([
  ["unknown"],
  ["run", "--no-op"],
  single,
  [...single, "--reference", "--no-op"],
  [...single, "--patch", "file", "--patch", "another"],
  [...single, "--patch", "missing.patch"],
])("returns usage for %j", async (args) => {
  const { deps, stdout, stderr } = scripted();
  deps.readFile.mockRejectedValue(new Error("read failed"));
  expect(await main(args, deps)).toBe(2);
  expect(stderr.join("\n")).toContain("Usage: harness");
  expect(stdout).toEqual([]);
  expect(deps.runTask).not.toHaveBeenCalled();
  expect(deps.createDatabase).not.toHaveBeenCalled();
});

test.each([
  [["--patch", "-"], "patch-file", "patch contents", 0, "named"],
  [
    ["--patch", "file.patch"],
    "patch-file",
    "patch contents",
    "file.patch",
    "named",
  ],
  [
    ["--reference"],
    "reference",
    "patch contents",
    fixture("example").referencePatchPath,
    undefined,
  ],
  [["--no-op"], "no-op", "", undefined, undefined],
] as const)(
  "reads the patch and records its metadata for %j",
  async (args, source, patch, path, namespace) => {
    const { deps, stdout, order, database } = scripted();
    const flags = namespace ? ["--namespace", namespace] : [];
    expect(await main([...single, ...args, ...flags], deps)).toBe(
      patch ? 0 : 1,
    );
    if (path === undefined) expect(deps.readFile).not.toHaveBeenCalled();
    else expect(deps.readFile).toHaveBeenCalledWith(path, "utf8");
    expect(deps.runTask).toHaveBeenCalledWith(fixture("example"), patch);
    expect(database.recordRun).toHaveBeenCalledWith(
      fixture("example"),
      verdict("example", Boolean(patch)),
      {
        patch,
        namespace: namespace ?? "harness-proof",
        promptVersion: source,
      },
    );
    expect(order).toEqual(["print", "record", "print"]);
    expect(stdout.at(-1)).toBe("run id: recorded-id");
    expect(database.close).toHaveBeenCalledOnce();
  },
);

test("records a thrown runner error and still closes the database", async () => {
  const { deps, database } = scripted();
  const error = new Error("Docker unavailable");
  deps.runTask.mockRejectedValue(error);
  expect(await main([...single, "--no-op"], deps)).toBe(2);
  expect(database.recordError).toHaveBeenCalledWith(fixture("example"), error, {
    patch: "",
    namespace: "harness-proof",
    promptVersion: "no-op",
  });
  expect(database.recordRun).not.toHaveBeenCalled();
  expect(database.close).toHaveBeenCalledOnce();
});

test("keeps the verdict visible when recording fails and closes the database", async () => {
  const { deps, database, stdout, stderr } = scripted();
  database.recordRun.mockRejectedValue(new Error("database rejected the run"));
  expect(await main([...single, "--reference"], deps)).toBe(2);
  expect(stdout.join("\n")).toContain("resolved: true");
  expect(stderr).toEqual([
    "Could not record the run in Postgres: Error: database rejected the run",
  ]);
  expect(database.close).toHaveBeenCalledOnce();
});

test("returns 2 if closing the database fails", async () => {
  const { deps, database, stderr } = scripted();
  database.close.mockRejectedValue(new Error("close failed"));
  expect(await main([...single, "--reference"], deps)).toBe(2);
  expect(database.close).toHaveBeenCalledOnce();
  expect(stderr).toEqual([
    "Could not close the database connection: Error: close failed",
  ]);
});

test("runs no-op then reference for each task in sorted order", async () => {
  const { deps, stdout } = scripted();
  expect(await main([...batch, "--no-db"], deps)).toBe(0);
  expect(
    deps.runTask.mock.calls.map(([task, patch]) => [task.id, patch]),
  ).toEqual([
    ["alpha", ""],
    ["alpha", "patch contents"],
    ["beta", ""],
    ["beta", "patch contents"],
  ]);
  expect(stdout.at(-1)).toBe("harness check: PASS");
});

test("reports each unexpected row and exits 1", async () => {
  const { deps, stdout } = scripted();
  deps.runTask.mockImplementation(async (task) =>
    verdict(task.id, task.id === "alpha"),
  );
  expect(await main([...batch, "--no-db"], deps)).toBe(1);
  expect(stdout.at(-1)).toBe(
    "harness check: FAIL - alpha no-op did not fail the target test (resolved), beta reference did not resolve",
  );
});

test.each([
  "timeout",
  "error",
  "no_tests",
  "suite_failed",
  "patch_failed",
] as const)("rejects a no-op with failure %s", async (failure) => {
  const { deps, stdout } = scripted();
  deps.runTask.mockResolvedValueOnce(verdict("alpha", false, failure));
  expect(await main([...batch, "--no-db"], deps)).toBe(1);
  expect(stdout.at(-1)).toBe(
    `harness check: FAIL - alpha no-op did not fail the target test (${failure})`,
  );
});

test("rejects a no-op whose target passed despite the failure label", async () => {
  const { deps, stdout } = scripted();
  deps.runTask.mockResolvedValueOnce({
    ...verdict("alpha", false),
    targetPassed: true,
  });
  expect(await main([...batch, "--no-db"], deps)).toBe(1);
  expect(stdout.at(-1)).toBe(
    "harness check: FAIL - alpha no-op did not fail the target test (target_failed)",
  );
});

test("rejects a resolved reference that touches protected paths", async () => {
  const { deps, stdout } = scripted();
  deps.runTask.mockResolvedValueOnce(verdict("alpha", false));
  deps.runTask.mockResolvedValueOnce({
    ...verdict("alpha", true),
    patchTouchedTests: true,
  });
  expect(await main([...batch, "--no-db"], deps)).toBe(1);
  expect(stdout.at(-1)).toBe(
    "harness check: FAIL - alpha reference patch touches protected paths",
  );
});

test("runs only selected folders in sorted order", async () => {
  const { deps, stdout } = scripted();
  deps.readdir.mockResolvedValueOnce([
    { name: "beta", isDirectory: () => true },
    { name: "gamma", isDirectory: () => true },
    { name: "alpha", isDirectory: () => true },
  ]);
  expect(
    await main(
      [...batch, "--only", "beta", "--only", "alpha", "--no-db"],
      deps,
    ),
  ).toBe(0);
  expect(
    deps.runTask.mock.calls.map(([task, patch]) => [task.id, patch]),
  ).toEqual([
    ["alpha", ""],
    ["alpha", "patch contents"],
    ["beta", ""],
    ["beta", "patch contents"],
  ]);
  expect(stdout.at(-1)).toBe("harness check: PASS");
});

test.each(["unknown", "ignored.txt"])(
  "rejects --only %s with usage",
  async (id) => {
    const { deps, stdout, stderr } = scripted();
    expect(await main([...batch, "--only", "alpha", "--only", id], deps)).toBe(
      2,
    );
    expect(stderr.join("\n")).toContain(`Unknown task id "${id}".`);
    expect(stderr.join("\n")).toContain("[--only <task id>]");
    expect(stdout).toEqual([]);
    expect(deps.loadTask).not.toHaveBeenCalled();
  },
);

test("continues the batch after a runner or recorder error", async () => {
  const { deps, database, stdout } = scripted();
  deps.runTask.mockRejectedValueOnce(new Error("sandbox unavailable"));
  database.recordRun.mockRejectedValueOnce(new Error("database unavailable"));
  expect(await main(batch, deps)).toBe(2);
  expect(deps.runTask).toHaveBeenCalledTimes(4);
  expect(database.recordError).toHaveBeenCalledOnce();
  expect(database.recordRun).toHaveBeenCalledTimes(3);
  expect(database.close).toHaveBeenCalledOnce();
  expect(stdout.at(-1)).toContain("alpha no-op could not run");
});

test("prints only JSON lines on stdout and never exposes connection details or keys", async () => {
  const { deps, database, stdout, stderr } = scripted();
  const password = "test-db-secret";
  const url = `postgres://example:${password}@localhost/example`;
  const key = "test-api-secret";
  vi.stubEnv("DATABASE_URL", url);
  vi.stubEnv("LLM_API_KEY", key);
  try {
    deps.runTask.mockResolvedValueOnce({
      ...verdict("alpha", false),
      output: `${url} ${password} ${key}`,
    });
    deps.runTask.mockRejectedValueOnce(
      new Error(`sandbox unavailable\n  ${url} ${password} ${key}`, {
        cause: new Error("private cause"),
      }),
    );
    database.recordRun.mockRejectedValueOnce(
      new Error(`insert failed ${url} ${password} ${key}`),
    );
    database.recordRun.mockResolvedValueOnce(url);
    database.recordError.mockResolvedValueOnce(password);
    expect(await main([...batch, "--json"], deps)).toBe(2);
    expect(stdout.map((line) => JSON.parse(line))).toMatchObject([
      { taskId: "alpha", patchSource: "no-op", resolved: false },
      { taskId: "alpha", patchSource: "reference", resolved: null },
      { taskId: "beta", patchSource: "no-op", resolved: false },
      { taskId: "beta", patchSource: "reference", resolved: true },
    ]);
    const messages = [...stdout, ...stderr].join("\n");
    expect(stderr).toContain(
      "alpha reference could not run: Error: sandbox unavailable [redacted] [redacted] [redacted]",
    );
    expect(stderr).toContain(
      "Could not record the run in Postgres: Error: insert failed [redacted] [redacted] [redacted]",
    );
    for (const secret of ["postgres://", password, key, "private cause"]) {
      expect(messages).not.toContain(secret);
    }
    expect(stdout.join("\n")).not.toContain("sandbox unavailable");
    expect(stdout.join("\n")).not.toContain("insert failed");
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each(["run", "run-all"])(
  "reports a redacted task validation error for %s",
  async (mode) => {
    const { deps, stdout, stderr } = scripted();
    const password = "test-db-secret";
    const url = `postgres://example:${password}@localhost/example`;
    const key = "test-api-secret";
    const message = 'task.json: "difficulty" must be easy, medium, or hard';
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("LLM_API_KEY", key);
    try {
      deps.loadTask.mockRejectedValueOnce(
        new Error(`${message} ${url} ${password} ${key}`),
      );
      const args = mode === "run" ? [...single, "--no-op"] : batch;
      expect(await main([...args, "--no-db", "--json"], deps)).toBe(2);
      const id = mode === "run" ? "example" : "alpha";
      expect(stderr).toContain(
        `Could not load task ${id}: Error: ${message} [redacted] [redacted] [redacted]`,
      );
      expect(stdout.map((line) => JSON.parse(line))).toHaveLength(
        mode === "run" ? 0 : 2,
      );
      const messages = [...stdout, ...stderr].join("\n");
      for (const secret of ["postgres://", password, key]) {
        expect(messages).not.toContain(secret);
      }
      expect(stdout.join("\n")).not.toContain(message);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test("collapses whitespace and limits reasons to 300 characters", async () => {
  const { deps, stderr } = scripted();
  deps.createDatabase.mockImplementation(() => {
    throw new Error(`Postgres\n    unavailable ${"x".repeat(400)}`);
  });
  expect(await main([...single, "--reference"], deps)).toBe(2);
  const reason = "Error: Postgres unavailable ";
  expect(stderr).toEqual([
    `Could not record the run in Postgres: ${reason}${"x".repeat(300 - reason.length)}`,
  ]);
});

test("uses a fixed reason for thrown values that are not errors", async () => {
  const { deps, stderr } = scripted();
  deps.runTask.mockRejectedValue("failure details");
  expect(await main([...single, "--no-op", "--no-db"], deps)).toBe(2);
  expect(stderr).toEqual(["example no-op could not run: Unknown error"]);
});

describe("Postgres and Docker CLI integration", () => {
  const connectionString =
    process.env.DATABASE_URL ??
    "postgres://repo_fixer:repo_fixer_dev@127.0.0.1:5432/repo_fixer";
  const queries = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 5_000,
  });
  queries.on("error", () => {});
  const namespace = `test-cli-${randomUUID()}`;
  const benchmarkRoot = new URL("../../../bench/tasks/", import.meta.url);
  const taskCount = readdirSync(benchmarkRoot, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory(),
  ).length;
  let unavailable: string | undefined;
  let databaseAvailable = false;

  beforeAll(async () => {
    try {
      await queries.query("SELECT 1");
      databaseAvailable = true;
    } catch {
      unavailable = "Postgres unavailable. Try npm run db:up.";
    }
    if (!unavailable) {
      try {
        await promisify(execFile)(
          "docker",
          ["image", "inspect", "repo-fixer-python"],
          { timeout: 10_000 },
        );
      } catch {
        unavailable = "repo-fixer-python image or Docker daemon unavailable.";
      }
    }
    if (unavailable)
      process.stderr.write(`CLI integration skipped: ${unavailable}\n`);
  }, 20_000);

  afterAll(async () => {
    try {
      if (databaseAvailable && !unavailable) {
        await queries.query("DELETE FROM runs WHERE namespace = $1", [
          namespace,
        ]);
        const {
          rows: [row],
        } = await queries.query<{ count: string }>(
          "SELECT count(*) FROM runs WHERE namespace = $1",
          [namespace],
        );
        expect(Number(row.count)).toBe(0);
      }
    } finally {
      await queries.end();
    }
  }, 10_000);

  test(
    "checks every benchmark task and records two runs per task",
    async ({ skip }) => {
      if (unavailable) skip(unavailable);
      expect(taskCount).toBeGreaterThanOrEqual(7);
      const lines: string[] = [];
      vi.stubEnv("DATABASE_URL", connectionString);
      try {
        expect(
          await main(["run-all", "--namespace", namespace], {
            stdout: (line) => {
              lines.push(line);
            },
            stderr: (line) => {
              lines.push(line);
            },
          }),
          lines.join("\n"),
        ).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
      const {
        rows: [row],
      } = await queries.query<{
        total: string;
        resolved: string;
        unresolved: string;
      }>(
        `SELECT count(*) AS total, count(*) FILTER (WHERE resolved) AS resolved,
         count(*) FILTER (WHERE NOT resolved) AS unresolved FROM runs WHERE namespace = $1`,
        [namespace],
      );
      expect(row).toEqual({
        total: String(2 * taskCount),
        resolved: String(taskCount),
        unresolved: String(taskCount),
      });
    },
    60_000 + 15_000 * taskCount,
  );
});
