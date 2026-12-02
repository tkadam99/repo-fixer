import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import type { RunResult } from "@repo-fixer/core";
import { createDatabase, loadTask, runTask } from "../src/index.js";
import type { Database, LoadedTask } from "../src/index.js";

const connectionString =
  process.env.DATABASE_URL ??
  "postgres://repo_fixer:repo_fixer_dev@127.0.0.1:5432/repo_fixer";
const prefix = `test-db-${randomUUID()}-`;
const stepNamespace = `${prefix}steps`;
const queries = new pg.Pool({
  connectionString,
  connectionTimeoutMillis: 5_000,
});
queries.on("error", () => {});
const unavailable =
  "Postgres integration skipped: database unavailable. Try npm run db:up";
let database: Database;
let available = false;

beforeAll(async () => {
  try {
    await queries.query("SELECT 1");
  } catch {
    process.stderr.write(`${unavailable}\n`);
    return;
  }
  database = createDatabase(connectionString);
  available = true;
}, 10_000);

afterAll(async () => {
  try {
    if (available) {
      await queries.query("DELETE FROM runs WHERE namespace = $1", [
        stepNamespace,
      ]);
      // Limit deletes to this invocation. The count also detects rows from an earlier run.
      await queries.query("DELETE FROM runs WHERE task_id LIKE $1", [
        `${prefix}%`,
      ]);
      await queries.query("DELETE FROM tasks WHERE id LIKE $1", [`${prefix}%`]);
      const {
        rows: [row],
      } = await queries.query<{ count: string }>(
        "SELECT count(*) FROM runs WHERE task_id LIKE $1",
        ["test-db-%"],
      );
      expect(Number(row.count)).toBe(0);
      process.stdout.write(
        `Postgres cleanup: ${row.count} runs matching test-db-%\n`,
      );
    }
  } finally {
    await Promise.all([database?.close(), queries.end()]);
  }
}, 10_000);

function taskFixture(overrides: Partial<LoadedTask> = {}): LoadedTask {
  return {
    id: `${prefix}${randomUUID()}`,
    language: "python",
    category: "off-by-one",
    difficulty: "easy",
    split: "dev",
    testCommand: ["pytest", "-q"],
    targetTest: "tests/test_example.py::test_example",
    restorePaths: ["tests"],
    repoDir: "repo",
    issuePath: "issue.md",
    referencePatchPath: "reference.patch",
    ...overrides,
  };
}

function runFixture(
  task: LoadedTask,
  overrides: Partial<RunResult> = {},
): RunResult {
  return {
    taskId: task.id,
    resolved: false,
    targetPassed: false,
    suitePassed: true,
    failure: "target_failed",
    patchTouchedTests: true,
    durationMs: 80,
    output: "Target test failed",
    ...overrides,
  };
}

test("upserting a task updates its fields and preserves created_at", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  await database.upsertTask(task);
  const created = new Date("2020-01-01T00:00:00.000Z");
  await queries.query("UPDATE tasks SET created_at = $2 WHERE id = $1", [
    task.id,
    created,
  ]);
  await database.upsertTask({
    ...task,
    category: "boundary-condition",
    targetTest: "tests/test_new.py",
  });

  const { rows } = await queries.query(
    "SELECT id, language, category, difficulty, split, target_test, created_at FROM tasks WHERE id = $1",
    [task.id],
  );
  expect(rows).toEqual([
    {
      id: task.id,
      language: task.language,
      category: "boundary-condition",
      difficulty: task.difficulty,
      split: task.split,
      target_test: "tests/test_new.py",
      created_at: created,
    },
  ]);
});

test("persists agent run metadata and inserts steps atomically", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const config = {
    maxRounds: 12,
    maxConsecutiveToolErrors: 6,
    roundWarning: false,
  };
  const meta = {
    stopReason: "submitted",
    rounds: 2,
    modelCalls: 1,
    cachedCalls: 1,
    tokensIn: 7,
    tokensOut: 4,
    config,
  };
  const id = await database.recordRun(task, runFixture(task), {
    ...meta,
    namespace: stepNamespace,
  });
  await expect(database.getRun(id)).resolves.toMatchObject(meta);
  const steps = [
    {
      idx: 1,
      type: "agent_round",
      content: { cumulativeInput: 4, cumulativeOutput: 1 },
      text: "inspect",
      toolCalls: [{ name: "read_file" }],
      toolResults: [{ content: "text" }],
      tokensIn: 4,
      tokensOut: 1,
    },
    {
      idx: 2,
      type: "agent_round",
      content: { cumulativeInput: 7, cumulativeOutput: 4 },
      text: "",
      toolCalls: [{ name: "submit" }],
      toolResults: [{ content: "submitted" }],
      tokensIn: 3,
      tokensOut: 3,
    },
  ];
  await expect(
    database.recordSteps(id, [steps[0], steps[0]]),
  ).rejects.toMatchObject({ code: "23505" });
  const sql = `SELECT idx, type, content, text, tool_calls AS "toolCalls",
               tool_results AS "toolResults", tokens_in AS "tokensIn", tokens_out AS "tokensOut"
               FROM steps WHERE run_id = $1 ORDER BY idx`;
  expect((await queries.query(sql, [id])).rows).toEqual([]);
  await database.recordSteps(id, steps);
  expect((await queries.query(sql, [id])).rows).toEqual(steps);
});

test("records a verdict and automatically stores its task", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const id = await database.recordRun(task, runFixture(task), {
    patch: "candidate patch",
  });

  await expect(database.getRun(id)).resolves.toEqual({
    id,
    taskId: task.id,
    status: "done",
    resolved: false,
    targetPassed: false,
    suitePassed: true,
    failureCategory: "target_failed",
    patchTouchedTests: true,
    latencyMs: null,
    totalMs: 80,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    patch: "candidate patch",
    output: "Target test failed",
    stopReason: null,
    rounds: null,
    modelCalls: null,
    cachedCalls: null,
    config: null,
  });
  const {
    rows: [row],
  } = await queries.query(
    "SELECT tasks.target_test, runs.finished_at FROM tasks JOIN runs ON runs.task_id = tasks.id WHERE runs.id = $1",
    [id],
  );
  expect(row).toEqual({
    target_test: task.targetTest,
    finished_at: expect.any(Date),
  });
  await expect(database.getRun(randomUUID())).resolves.toBeUndefined();
});

test("rounds milliseconds, clamps int4 values, and drops non-finite values", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const result = runFixture(task);
  const rounded = await database.recordRun(task, result, {
    latencyMs: 721.43,
    totalMs: 1923.9,
    tokensIn: 9.8,
    tokensOut: 2.2,
  });
  await expect(database.getRun(rounded)).resolves.toMatchObject({
    latencyMs: 721,
    totalMs: 1924,
    tokensIn: 10,
    tokensOut: 2,
  });

  const clamped = await database.recordRun(task, result, {
    latencyMs: NaN,
    totalMs: Infinity,
    tokensIn: -Infinity,
    tokensOut: 1e12,
  });
  await expect(database.getRun(clamped)).resolves.toMatchObject({
    latencyMs: null,
    totalMs: null,
    tokensIn: 0,
    tokensOut: 2_147_483_647,
  });
});

test("stores a patch application failure as a completed verdict", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const id = await database.recordRun(
    task,
    runFixture(task, { failure: "patch_failed", patchApplied: false }),
  );
  await expect(database.getRun(id)).resolves.toMatchObject({
    status: "done",
    failureCategory: "patch_failed",
  });
});

test("stores a resolved verdict without a failure category", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const id = await database.recordRun(
    task,
    runFixture(task, {
      resolved: true,
      targetPassed: true,
      failure: undefined,
      patchTouchedTests: undefined,
    }),
  );
  await expect(database.getRun(id)).resolves.toMatchObject({
    resolved: true,
    targetPassed: true,
    suitePassed: true,
    failureCategory: null,
    patchTouchedTests: false,
  });
});

test("round-trips model metadata, token counts, and numeric cost", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const id = await database.recordRun(task, runFixture(task), {
    model: "test-model",
    promptVersion: "v1",
    namespace: "integration",
    tokensIn: 123,
    tokensOut: 45,
    costUsd: 0.012345,
  });
  const {
    rows: [meta],
  } = await queries.query(
    "SELECT model, prompt_version, namespace FROM runs WHERE id = $1",
    [id],
  );
  expect(meta).toEqual({
    model: "test-model",
    prompt_version: "v1",
    namespace: "integration",
  });
  await expect(database.getRun(id)).resolves.toMatchObject({
    tokensIn: 123,
    tokensOut: 45,
    costUsd: 0.012345,
  });
});

test("stores infrastructure errors with null verdicts and redacted URLs", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const message = `Unavailable postgres://tester:example-secret@127.0.0.1/db and postgresql://user:other-secret@localhost/db ${"x".repeat(1_100)}`;
  const id = await database.recordError(task, new TypeError(message), {
    totalMs: 14.6,
  });
  const row = await database.getRun(id);

  expect(row).toMatchObject({
    status: "error",
    resolved: null,
    targetPassed: null,
    suitePassed: null,
    failureCategory: "error",
    totalMs: 15,
  });
  expect(row?.output).toMatch(
    /^TypeError: Unavailable \[redacted\] and \[redacted\] /,
  );
  expect(row?.output).toHaveLength(1_000);
  expect(row?.output).not.toMatch(
    /postgres(?:ql)?:\/\/|example-secret|other-secret/,
  );
});

test("strips NULs from patch and output before inserting", async ({ skip }) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const id = await database.recordRun(
    task,
    runFixture(task, { output: "output\0text" }),
    { patch: "patch\0text" },
  );
  await expect(database.getRun(id)).resolves.toMatchObject({
    patch: "patchtext",
    output: "outputtext",
  });
});

test("caps patch size and keeps the tail of long output", async ({ skip }) => {
  skip(!available, unavailable);
  const task = taskFixture();
  const tail = `${"x".repeat(19_996)}tail`;
  const patch = "p".repeat(1_048_576);
  const id = await database.recordRun(
    task,
    runFixture(task, { output: `discard this${tail}` }),
    { patch: `${patch}extra` },
  );
  await expect(database.getRun(id)).resolves.toMatchObject({
    patch,
    output: tail,
  });
});

test("rolls back the newly upserted task when the run insert fails", async ({
  skip,
}) => {
  skip(!available, unavailable);
  const task = taskFixture();
  // This overflows runs.cost_usd after the task insert has succeeded.
  await expect(
    database.recordRun(task, runFixture(task), { costUsd: 1_000_000 }),
  ).rejects.toMatchObject({ code: "22003" });
  const { rows } = await queries.query("SELECT id FROM tasks WHERE id = $1", [
    task.id,
  ]);
  expect(rows).toEqual([]);
});

test.for([NaN, Infinity, -1])(
  "stores an invalid cost of %s as zero",
  async (costUsd, { skip }) => {
    skip(!available, unavailable);
    const task = taskFixture();
    const id = await database.recordRun(task, runFixture(task), { costUsd });
    await expect(database.getRun(id)).resolves.toMatchObject({ costUsd: 0 });
  },
);

test("requires DATABASE_URL when no connection string is given", () => {
  vi.stubEnv("DATABASE_URL", undefined);
  try {
    expect(() => createDatabase()).toThrow("DATABASE_URL");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("sanitizes connection failures and supports closing twice", async () => {
  const unreachable = createDatabase(
    "postgres://unreachable-user:unreachable-secret@127.0.0.1:1/db",
  );
  try {
    const error: unknown = await unreachable
      .getRun(randomUUID())
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty(
      "message",
      "Could not connect to Postgres. Is it running? Try npm run db:up",
    );
    expect(error).not.toHaveProperty("cause");
  } finally {
    await unreachable.close();
    await unreachable.close();
  }
}, 10_000);

test("records a real resolved pagination run", async ({ skip }) => {
  skip(!available, unavailable);
  try {
    await promisify(execFile)(
      "docker",
      ["image", "inspect", "repo-fixer-python"],
      { timeout: 10_000 },
    );
  } catch {
    const reason =
      "Postgres sandbox integration skipped: repo-fixer-python image or Docker daemon unavailable";
    process.stderr.write(`${reason}\n`);
    skip(reason);
  }
  const fixture = await loadTask(
    fileURLToPath(
      new URL("../../../bench/tasks/py-001-pagination/", import.meta.url),
    ),
  );
  const task = taskFixture({ ...fixture, id: `${prefix}${randomUUID()}` });
  const patch = await readFile(task.referencePatchPath, "utf8");
  const result = await runTask(task, patch);
  expect(result, result.output).toMatchObject({ resolved: true });
  const id = await database.recordRun(task, result, { patch });
  await expect(database.getRun(id)).resolves.toMatchObject({
    resolved: true,
    targetPassed: true,
    suitePassed: true,
    patchTouchedTests: false,
  });
}, 120_000);
