import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { agentArgs, runAgentChild } from "../src/child.js";
import { createQueueStore } from "../src/store.js";
import { runWorker, validateRequest, withinBudget } from "../src/worker.js";
import type {
  QueueStore,
  RequestOptions,
  RequestRow,
  RequestResult,
} from "../src/worker.js";

const row: RequestRow = {
  id: "req-1",
  task_id: "py-001-pagination",
  prompt_version: "v1",
  tools_mode: "direct",
  max_rounds: 12,
  run_tests: false,
  round_warning: false,
};
const request: RequestOptions = {
  taskId: "py-001-pagination",
  prompt: "v1",
  tools: "direct",
  maxRounds: 12,
  runTests: false,
  roundWarning: false,
};
const runId = "435eb150-125f-4ec3-a2b3-f58bd2580d73";
const root = resolve("repo root");

test.each(["v1", "v2", "v3"] as const)(
  "accepts prompt %s and either allowed tool mode",
  (prompt) => {
    expect(validateRequest({ ...row, prompt_version: prompt }, "dev")).toEqual({
      ...request,
      prompt,
    });
    expect(
      validateRequest(
        { ...row, prompt_version: prompt, tools_mode: "mcp", max_rounds: 20 },
        "dev",
      ),
    ).toEqual({ ...request, prompt, tools: "mcp", maxRounds: 20 });
  },
);

test.each([
  "py-001;whoami",
  "py-001 & whoami",
  "../task",
  "py-001\n",
  "UPPER",
  "",
])("rejects unsafe task id %j", (id) =>
  expect(validateRequest({ ...row, task_id: id }, "dev")).toBe(
    "invalid task id",
  ),
);

test.each([0, 21, 1.5, "12"])("rejects invalid round count %j", (rounds) => {
  expect(validateRequest({ ...row, max_rounds: rounds }, "dev")).toBe(
    "invalid max rounds",
  );
});

test("rejects held-out and missing tasks, unlisted modes and non-boolean flags", () => {
  expect(validateRequest(row, "heldout")).toBe("task is missing or not dev");
  expect(validateRequest(row, undefined)).toBe("task is missing or not dev");
  expect(validateRequest({ ...row, prompt_version: "v4" }, "dev")).toBe(
    "invalid prompt version",
  );
  expect(validateRequest({ ...row, tools_mode: "mcp|other" }, "dev")).toBe(
    "invalid tools mode",
  );
  expect(validateRequest({ ...row, run_tests: "true" }, "dev")).toBe(
    "invalid request flags",
  );
});

test("builds a fixed argument array without optional flags by default", () => {
  const expected = [
    "--env-file=" + join(root, ".env"),
    join(root, "packages", "agent", "dist", "bin.js"),
    "run",
    "--task",
    row.task_id,
    "--prompt",
    "v1",
    "--max-rounds",
    "12",
    "--namespace",
    "dashboard",
    "--live",
    "--json",
  ];
  expect(agentArgs(root, request)).toEqual(expected);
  expect(
    agentArgs(root, {
      ...request,
      runTests: true,
      roundWarning: true,
      tools: "mcp",
    }),
  ).toEqual([...expected, "--run-tests", "--round-warning", "--tools", "mcp"]);
});

test.each([
  { used: 287, allowed: true },
  { used: 288, allowed: true },
  { used: 289, allowed: false },
])(
  "checks usage $used plus the maximum against the budget",
  ({ used, allowed }) => {
    expect(withinBudget(used, 12, 300)).toBe(allowed);
  },
);

test("recovers before claiming requests and records their outcomes serially", async () => {
  const transitions: string[] = [];
  const pending = [
    row,
    { ...row, id: "req-2", task_id: "held" },
    { ...row, id: "req-3" },
    { ...row, id: "req-4" },
  ];
  const finished: [string, RequestResult][] = [];
  const controller = new AbortController();
  const store: QueueStore = {
    async recover() {
      transitions.push("recover");
    },
    async claim() {
      transitions.push("claim");
      return pending.shift();
    },
    async taskSplit(id) {
      return id === "held" ? "heldout" : "dev";
    },
    callsInLastDay: vi
      .fn<QueueStore["callsInLastDay"]>()
      .mockResolvedValueOnce(288)
      .mockResolvedValueOnce(289)
      .mockResolvedValueOnce(0),
    async finish(id, outcome) {
      transitions.push("finish");
      finished.push([id, outcome]);
    },
    markRunInterrupted: vi.fn(),
  };
  const run = vi
    .fn()
    .mockResolvedValueOnce({ status: "done", runId })
    .mockRejectedValueOnce(new Error("private process detail"));
  await runWorker({
    store,
    run,
    budget: 300,
    signal: controller.signal,
    async wait() {
      if (!pending.length) controller.abort();
    },
  });
  expect(transitions).toEqual([
    "recover",
    "claim",
    "finish",
    "claim",
    "finish",
    "claim",
    "finish",
    "claim",
    "finish",
  ]);
  expect(run).toHaveBeenCalledTimes(2);
  expect(finished).toEqual([
    ["req-1", { status: "done", runId }],
    ["req-2", { status: "error", error: "task is missing or not dev" }],
    ["req-3", { status: "error", error: "daily budget reached" }],
    ["req-4", { status: "error", error: "worker could not process request" }],
  ]);
});

test("marks only reported error runs interrupted after finishing the request", async () => {
  const controller = new AbortController();
  const pending = ["failed-linked", "done-linked", "failed-unlinked"].map(
    (id) => ({ ...row, id }),
  );
  const finish = vi.fn<QueueStore["finish"]>().mockResolvedValue(undefined);
  const markRunInterrupted = vi
    .fn<QueueStore["markRunInterrupted"]>()
    .mockRejectedValueOnce(new Error("private driver error"));
  const store: QueueStore = {
    recover: vi.fn().mockResolvedValue(undefined),
    claim: async () => pending.shift(),
    taskSplit: vi.fn().mockResolvedValue("dev"),
    callsInLastDay: vi.fn().mockResolvedValue(0),
    finish,
    markRunInterrupted,
  };
  const failed: RequestResult = {
    status: "error",
    error: "agent timed out",
    runId,
  };
  const done: RequestResult = { status: "done", runId };
  const unlinked: RequestResult = {
    status: "error",
    error: "could not run agent",
  };
  const run = vi
    .fn()
    .mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(done)
    .mockResolvedValueOnce(unlinked);
  await runWorker({
    store,
    run,
    budget: 300,
    signal: controller.signal,
    async wait() {
      if (!pending.length) controller.abort();
    },
  });
  expect(finish.mock.calls).toEqual([
    ["failed-linked", failed],
    ["done-linked", done],
    ["failed-unlinked", unlinked],
  ]);
  expect(markRunInterrupted).toHaveBeenCalledExactlyOnceWith(runId);
  expect(finish.mock.invocationCallOrder[0]).toBeLessThan(
    markRunInterrupted.mock.invocationCallOrder[0],
  );
  expect(markRunInterrupted.mock.invocationCallOrder[0]).toBeLessThan(
    finish.mock.invocationCallOrder[1],
  );
});

test("only updates running rows when interrupting a reported run", async () => {
  const query = vi.fn().mockResolvedValue({});
  await createQueueStore({ query }).markRunInterrupted(runId);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      /SET status = 'error', failure_category = 'interrupted', finished_at = now\(\)\s+WHERE id = \$1 AND status = 'running'/,
    ),
    [runId],
  );
});

test("recovers stuck rows in one transaction and claims a queued row atomically", async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ rows: [row] });
  const store = createQueueStore({ query });
  await store.recover();
  expect(await store.claim()).toBe(row);
  expect(query.mock.calls).toEqual([
    ["BEGIN"],
    [expect.stringMatching(/worker restarted[\s\S]+WHERE status = 'claimed'/)],
    [
      expect.stringMatching(
        /interrupted[\s\S]+WHERE status = 'running'[\s\S]+20 minutes/,
      ),
    ],
    ["COMMIT"],
    [
      expect.stringMatching(
        /UPDATE run_requests[\s\S]+FOR UPDATE SKIP LOCKED[\s\S]+RETURNING \*/,
      ),
    ],
  ]);
});

function fakeSpawn() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  const spawn = vi.fn(() => child);
  return {
    child,
    spawn,
    injected: spawn as unknown as NonNullable<
      Parameters<typeof runAgentChild>[3]
    >,
  };
}

afterEach(() => vi.useRealTimers());

test("uses no shell and links an unresolved run to a completed request", async () => {
  const { child, spawn, injected } = fakeSpawn();
  const pending = runAgentChild(
    root,
    request,
    new AbortController().signal,
    injected,
  );
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    agentArgs(root, request),
    expect.objectContaining({
      cwd: root,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  child.stdout.write("x".repeat(70 * 1024) + "\n");
  child.stdout.write(
    JSON.stringify({ taskId: request.taskId, runId, resolved: false }) + "\n",
  );
  child.emit("close", 1);
  expect(await pending).toEqual({ status: "done", runId });
});

test("kills a child on timeout and ignores its diagnostics", async () => {
  vi.useFakeTimers();
  const { child, injected } = fakeSpawn();
  const pending = runAgentChild(
    root,
    request,
    new AbortController().signal,
    injected,
  );
  child.stderr.write("private process detail");
  await vi.advanceTimersByTimeAsync(15 * 60 * 1_000);
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  child.emit("close", null);
  expect(await pending).toMatchObject({
    status: "error",
    error: "agent timed out",
  });
});

test("waits for the child to close after shutdown and preserves a reported run id", async () => {
  const { child, injected } = fakeSpawn();
  const controller = new AbortController();
  const pending = runAgentChild(root, request, controller.signal, injected);
  controller.abort();
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  child.stdout.write(JSON.stringify({ taskId: request.taskId, runId }) + "\n");
  child.emit("close", null);
  expect(await pending).toEqual({
    status: "error",
    runId,
    error: "worker stopped",
  });
});
