import type { RunResult } from "@repo-fixer/core";
import { afterEach, expect, test, vi } from "vitest";
import { createDatabase } from "../src/db.js";
import type { StepRecord } from "../src/db.js";
import type { LoadedTask } from "../src/task.js";

const { query, release } = vi.hoisted(() => ({
  query: vi.fn(),
  release: vi.fn(),
}));
vi.mock("pg", () => ({
  default: {
    Pool: class {
      on() {}
      async connect() {
        return { query, release };
      }
      async end() {}
    },
  },
}));

const task: LoadedTask = {
  id: "example",
  language: "python",
  category: "example",
  difficulty: "easy",
  split: "dev",
  testCommand: ["pytest"],
  targetTest: "test_example.py",
  restorePaths: ["tests"],
  repoDir: "repo",
  issuePath: "issue.md",
  referencePatchPath: "reference.patch",
};
const verdict: RunResult = {
  taskId: task.id,
  resolved: true,
  targetPassed: true,
  suitePassed: true,
  durationMs: 80,
  output: "passed",
};
const step: StepRecord = {
  idx: 1,
  type: "agent_round",
  text: "text",
  content: { cumulativeInput: 4 },
  toolCalls: [{ name: "read_file" }],
  toolResults: [{ content: "result" }],
  tokensIn: 4,
  tokensOut: 2,
};

afterEach(() => vi.resetAllMocks());

test("starts a live run and upserts its task in one transaction", async () => {
  query.mockResolvedValue({ rows: [{ id: "live-id" }] });
  const db = createDatabase("mock");
  const config = { maxRounds: 2 };
  expect(
    await db.startRun(task, {
      model: "model",
      namespace: "dashboard",
      promptVersion: "v3",
      config,
    }),
  ).toBe("live-id");
  expect(query.mock.calls).toEqual([
    ["BEGIN"],
    [expect.stringContaining("INSERT INTO tasks"), expect.any(Array)],
    [
      expect.stringContaining(
        "VALUES ($1, $2, $3, $4, 'running', $5) RETURNING id",
      ),
      ["example", "model", "v3", "dashboard", config],
    ],
    ["COMMIT"],
  ]);
  expect(release).toHaveBeenCalledWith(false);
  await db.close();
});

test("inserts a redeliverable step with conflict handling", async () => {
  query.mockResolvedValue({ rowCount: 0 });
  const db = createDatabase("mock");
  await db.recordStep("live-id", step);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("ON CONFLICT (run_id, idx) DO NOTHING"),
    [
      "live-id",
      1,
      "agent_round",
      step.content,
      "text",
      JSON.stringify(step.toolCalls),
      JSON.stringify(step.toolResults),
      4,
      2,
    ],
  );
  await db.close();
});

test("finishes the existing run with verdict fields and an end time", async () => {
  query.mockResolvedValue({ rowCount: 1 });
  const db = createDatabase("mock");
  await db.finishRun("live-id", verdict, {
    patch: "patch",
    rounds: 1,
    modelCalls: 1,
    cachedCalls: 0,
  });
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      /UPDATE runs SET[\s\S]*finished_at = now\(\)[\s\S]*WHERE id = \$1 AND status = 'running'/,
    ),
    [
      "live-id",
      "done",
      true,
      true,
      true,
      null,
      "patch",
      "passed",
      false,
      0,
      0,
      0,
      null,
      80,
      null,
      1,
      1,
      0,
      null,
      null,
      null,
      null,
    ],
  );
  await db.close();
});

test("fails the existing run and sanitizes the error output", async () => {
  query.mockResolvedValue({ rowCount: 1 });
  const db = createDatabase("mock");
  await db.failRun(
    "live-id",
    new Error("failed at postgres://example.invalid/db"),
    { tokensIn: 4 },
  );
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("finished_at = now()"),
    [
      "live-id",
      "error",
      null,
      null,
      null,
      "error",
      null,
      "Error: failed at [redacted]",
      false,
      4,
      0,
      0,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ],
  );
  await db.close();
});
