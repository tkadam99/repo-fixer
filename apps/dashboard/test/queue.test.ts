import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { devTaskIds, enqueueRun, recentRequests } from "../src/data/queue";

const { readQuery, queueQuery, connect, release, Pool } = vi.hoisted(() => {
  const readQuery = vi.fn();
  const queueQuery = vi.fn();
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query: queueQuery, release }));
  const Pool = vi.fn(function () {
    return { connect, on: vi.fn() };
  });
  return { readQuery, queueQuery, connect, release, Pool };
});

vi.mock("server-only", () => ({}));
vi.mock("pg", () => ({ default: { Pool } }));
vi.mock("../src/data/db", () => ({
  readOnly: async (
    read: (client: { query: typeof readQuery }) => Promise<unknown>,
  ) => ({
    data: await read({ query: readQuery }),
    canWrite: false,
  }),
}));

const valid = {
  taskId: "py-001-pagination",
  prompt: "v3",
  tools: "mcp",
  runTests: true,
  roundWarning: false,
  maxRounds: 12,
};
const requestId = "435eb150-125f-4ec3-a2b3-f58bd2580d73";
const issueTaskId = "github:tkadam99/repo-fixer-demo#1";
let benchDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  benchDir = await mkdtemp(join(tmpdir(), "repo-fixer-queue-test-"));
  await mkdir(join(benchDir, valid.taskId));
  await mkdir(join(benchDir, "py-heldout"));
  vi.stubEnv("BENCH_TASKS_DIR", benchDir);
  vi.stubEnv(
    "DASHBOARD_DATABASE_URL",
    "postgres://dashboard_ro:placeholder@localhost/example",
  );
  vi.stubEnv(
    "DASHBOARD_QUEUE_DATABASE_URL",
    "postgres://dashboard_queue:placeholder@localhost/example",
  );
  readQuery.mockResolvedValue({ rows: [{ id: valid.taskId }] });
  queueQuery.mockImplementation(async (sql: string) => {
    if (sql.includes("current_user")) return { rows: [{ allowed: true }] };
    if (sql.includes("count(*)")) return { rows: [{ full: false }] };
    if (sql.includes("INSERT")) return { rows: [{ id: requestId }] };
    return { rows: [] };
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(benchDir, { recursive: true, force: true });
});

it("lists only dev benchmark folders, excluding issue tasks and missing folders", async () => {
  await mkdir(join(benchDir, "py-002-config-defaults"));
  readQuery.mockResolvedValueOnce({
    rows: [
      { id: issueTaskId },
      { id: valid.taskId },
      { id: "py-002-config-defaults" },
      { id: "py-missing" },
    ],
  });
  expect((await devTaskIds()).data).toEqual([
    valid.taskId,
    "py-002-config-defaults",
  ]);
  expect(readQuery).toHaveBeenCalledExactlyOnceWith(
    "SELECT id FROM tasks WHERE split = 'dev' ORDER BY id",
  );
});

describe("enqueueRun", () => {
  it("reads dev IDs through the reader and inserts using only the queue connection", async () => {
    expect(await enqueueRun(valid)).toBe(requestId);
    expect(readQuery).toHaveBeenCalledExactlyOnceWith(
      "SELECT id FROM tasks WHERE split = 'dev' ORDER BY id",
    );
    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString:
          "postgres://dashboard_queue:placeholder@localhost/example",
      }),
    );
    expect(queueQuery.mock.calls).toEqual([
      ["BEGIN ISOLATION LEVEL READ COMMITTED"],
      ["SELECT current_user = 'dashboard_queue' AS allowed"],
      [expect.stringContaining("pg_advisory_xact_lock"), expect.any(Array)],
      [expect.stringContaining("status IN ('queued', 'claimed')")],
      [
        expect.stringContaining("INSERT INTO run_requests"),
        [valid.taskId, "v3", "mcp", true, false, 12],
      ],
      ["COMMIT"],
    ]);
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("refuses an issue task before any database call", async () => {
    await expect(enqueueRun({ ...valid, taskId: issueTaskId })).rejects.toThrow(
      "That task cannot be run from the dashboard.",
    );
    expect(readQuery).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    { options: { taskId: "py-heldout" }, error: "Choose a dev task." },
    { options: { taskId: "unknown" }, error: "Choose a dev task." },
    { options: { prompt: "v4" }, error: "Choose a valid prompt version." },
    { options: { tools: "other" }, error: "Choose a valid tools mode." },
    {
      options: { maxRounds: 0 },
      error: "Max rounds must be a whole number from 1 to 20.",
    },
    {
      options: { maxRounds: 21 },
      error: "Max rounds must be a whole number from 1 to 20.",
    },
    {
      options: { maxRounds: 2.5 },
      error: "Max rounds must be a whole number from 1 to 20.",
    },
    { options: { runTests: "true" }, error: "Run options must be boolean." },
    { options: { roundWarning: 1 }, error: "Run options must be boolean." },
  ])(
    "rejects $options before opening the queue connection",
    async ({ options, error }) => {
      await expect(enqueueRun({ ...valid, ...options })).rejects.toThrow(error);
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("rolls back without inserting when at least three requests are active", async () => {
    queueQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ full: true }] });
    await expect(enqueueRun(valid)).rejects.toThrow(
      "The queue already has 3 active requests.",
    );
    expect(queueQuery).toHaveBeenLastCalledWith("ROLLBACK");
    expect(queueQuery.mock.calls.some(([sql]) => sql.includes("INSERT"))).toBe(
      false,
    );
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("rejects a connection running under a different role before writing", async () => {
    queueQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ allowed: false }] });
    await expect(enqueueRun(valid)).rejects.toThrow(
      "Use the dashboard_queue role",
    );
    expect(queueQuery.mock.calls).toEqual([
      ["BEGIN ISOLATION LEVEL READ COMMITTED"],
      ["SELECT current_user = 'dashboard_queue' AS allowed"],
      ["ROLLBACK"],
    ]);
  });
});

it("reads recent requests and live-run links using only the reader", async () => {
  readQuery.mockResolvedValueOnce({
    rows: [
      {
        id: requestId,
        status: "claimed",
        linked_run_id: requestId,
        has_active_requests: true,
        error: "postgres://example.invalid/hidden",
      },
    ],
  });
  const result = await recentRequests();
  expect(result.data).toMatchObject({
    active: true,
    history: [{ linked_run_id: requestId, error: "[redacted]" }],
  });
  expect(readQuery).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      /r\.namespace = 'dashboard'[\s\S]+r\.started_at >= q\.claimed_at[\s\S]+LIMIT 10/,
    ),
  );
  expect(connect).not.toHaveBeenCalled();
});
