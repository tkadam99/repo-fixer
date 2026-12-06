import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { annotateAttempts, summarizeExperiments } from "../src/model/attempts";
import type { RunSummary } from "../src/model/attempts";
import { displayData, toolCalls } from "../src/model/display-data";
import { insideDirectory, localize, referencePath, touchedPaths } from "../src/model/localization";
import { classifyOutcome } from "../src/model/outcomes";
import type { Outcome } from "../src/model/outcomes";
import { shouldPoll } from "../src/model/polling";
import { clampPage, parseComparison, parseRunsQuery, runsPage, validRunId } from "../src/model/query";

const recordedOutcomes: [string | null, string | null, boolean, Outcome][] = [
  ["submitted", null, true, "resolved"],
  ["round_limit", "target_failed", false, "round_limit"],
  [null, null, true, "resolved"],
  [null, "target_failed", false, "failed"],
  ["round_limit", "error", false, "infrastructure_error"],
  ["round_limit", null, true, "resolved"],
  ["submitted", "patch_failed", false, "patch_rejected"],
  ["submitted", "target_failed", false, "failed"],
  ["llm_error", "target_failed", false, "infrastructure_error"],
];

describe("outcomes", () => {
  it.each(["queued", "running"])("treats %s as in progress before terminal outcomes", (status) => {
    expect(classifyOutcome({ status, resolved: true, stop_reason: "llm_error", failure_category: "patch_failed" }))
      .toBe("in_progress");
  });
  it.each(recordedOutcomes)("classifies done/%s/%s/%s as %s", (stop, failure, resolved, expected) => {
    expect(classifyOutcome({ status: "done", stop_reason: stop, failure_category: failure, resolved }))
      .toBe(expected);
  });

  it("gives a resolved verdict priority over all other fields", () => {
    expect(classifyOutcome({ status: "error", stop_reason: "llm_error", failure_category: "patch_failed", resolved: true }))
      .toBe("resolved");
  });

  it("gives infrastructure errors priority over patch rejection and the round limit", () => {
    expect(classifyOutcome({ status: "error", stop_reason: "round_limit", failure_category: "patch_failed", resolved: false }))
      .toBe("infrastructure_error");
  });

  it("gives patch rejection priority over the round limit", () => {
    expect(classifyOutcome({ status: "done", stop_reason: "round_limit", failure_category: "patch_failed", resolved: null }))
      .toBe("patch_rejected");
  });
});

it.each([
  { status: "queued", active: true },
  { status: "claimed", active: true },
  { status: "running", active: true },
  { status: "done", active: false },
  { status: "error", active: false },
  { status: "unknown", active: false },
])("polls $status only when active", ({ status, active }) => {
  expect(shouldPoll(status)).toBe(active);
});

function run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "a", task_id: "py-001", namespace: "exp-mcp", namespace_attempt: 1, split: "dev",
    started_at: "2026-12-01T12:00:00Z", model: "model", prompt_version: "v3",
    rounds: 10, tokens_in: 100, tokens_out: 20, model_calls: 4, cached_calls: 6,
    config: null, status: "done", stop_reason: "submitted", failure_category: null, resolved: true,
    ...overrides,
  };
}

describe("attempts", () => {
  it("keeps active attempts and dashboard runs out of experiment totals", () => {
    const baseline = [run(), run({ id: "retry", namespace: "exp-mcp-retry", task_id: "pending-task" })];
    const live = [
      run({ id: "new", namespace_attempt: 2, status: "running", rounds: null, resolved: null }),
      run({ id: "queued", task_id: "pending-task", namespace_attempt: 1, status: "queued", resolved: null }),
      run({ id: "dashboard-run", namespace: "dashboard", status: "running", rounds: null, tokens_in: null, tokens_out: null, resolved: null }),
    ];
    const attempts = annotateAttempts([...baseline, ...live]);
    expect(summarizeExperiments(attempts, new Map())).toEqual(
      summarizeExperiments(annotateAttempts(baseline), new Map()),
    );
    expect(runsPage(attempts, parseRunsQuery({})).rows.map(({ id }) => id)).not.toContain("dashboard-run");
    expect(runsPage(attempts, parseRunsQuery({ group: "dashboard_runs", outcome: "in_progress" })).rows)
      .toMatchObject([{ id: "dashboard-run", outcome: "in_progress" }]);
  });
  it("keeps the infrastructure failure visible and counts the later MCP retry", () => {
    const first = run({ resolved: false, failure_category: "error", rounds: 3 });
    const others = Array.from({ length: 8 }, (_, i) => run({
      id: "task-" + (i + 2), task_id: "py-00" + (i + 2),
      stop_reason: i === 0 ? "round_limit" : "submitted", resolved: i !== 0,
    }));
    const retry = run({ id: "retry", namespace: "exp-mcp-retry", rounds: 12 });
    const attempts = annotateAttempts([retry, ...others, first]);
    expect(attempts.filter((row) => row.task_id === first.task_id).map(({ id, attempt }) => ({ id, attempt })))
      .toEqual([{ id: "a", attempt: 1 }, { id: "retry", attempt: 2 }]);
    const row = summarizeExperiments(attempts, new Map([
      ["a", { firstReadRound: 1, firstEditRound: null }],
      ["retry", { firstReadRound: 3, firstEditRound: null }],
    ])).find((item) => item.namespace === "exp-mcp");
    expect(row).toMatchObject({
      runCount: 10, taskCount: 9, firstResolved: 7, eventuallyResolved: 8,
      infrastructureErrors: 1, avgRounds: 92 / 9, avgTokensTotal: 120, avgFirstRead: 3, neverRead: 8,
    });
  });

  it("uses the stored namespace order and only attaches a retry to a non-resolved parent", () => {
    const attempts = annotateAttempts([
      run({ id: "second", namespace_attempt: 2 }),
      run({ id: "first" }),
      run({ id: "unlinked", namespace: "exp-mcp-retry" }),
    ]);
    expect(attempts.map(({ id, attempt, effectiveNamespace }) => [id, attempt, effectiveNamespace])).toEqual([
      ["first", 1, "exp-mcp"], ["second", 2, "exp-mcp"], ["unlinked", 1, "exp-mcp-retry"],
    ]);
    expect(summarizeExperiments(attempts, new Map()).find((row) => row.namespace === "exp-mcp-retry"))
      .toMatchObject({ runCount: 1, taskCount: 1 });
  });
});

describe("localization", () => {
  const paths = touchedPaths([
    "diff --git a/src/example.py b/src/example.py",
    "--- a/src/example.py", "+++ b/src/example.py", "@@ -1 +1 @@", "-old", "+new",
    'diff --git "a/src/old name.py" "b/src/new name.py"', "similarity index 100%",
  ].join("\n"));

  it("extracts stable relative paths from Git headers with prefixes and quoted names", () => {
    expect([...paths]).toEqual(["src/example.py", "src/old name.py", "src/new name.py"]);
  });

  it.each([
    ["read_file", "edit_file", { firstReadRound: 1, firstEditRound: 3 }],
    ["edit_file", "read_file", { firstReadRound: 3, firstEditRound: 1 }],
    ["search_text", "list_files", { firstReadRound: null, firstEditRound: null }],
  ] as const)("tracks first touched-file rounds for %s then %s", (first, second, expected) => {
    expect(localize([
      { idx: 3, tool_calls: [{ name: second, arguments: { path: "src/example.py" } }] },
      { idx: 1, tool_calls: [{ name: first, arguments: { path: "./src\\example.py" } }] },
      { idx: 2, tool_calls: [{ name: "read_file", arguments: { path: "other.py" } }] },
    ], paths)).toEqual(expected);
  });

  it("only permits paths for known IDs and rejects outside and sibling directory paths", () => {
    const root = resolve("bench/tasks");
    const task = "py-001-pagination";
    const invalid = ["../escape", "/absolute", "C:\\absolute", "py/001", "Py-001", "py-001\n"];
    const known = new Set([task, ...invalid]);
    expect(referencePath(root, task, known)).toBe(resolve(root, task, "reference.patch"));
    for (const id of [...invalid, "missing"]) expect(referencePath(root, id, known)).toBeNull();
    expect(insideDirectory(root, root)).toBe(false);
    expect(insideDirectory(root, resolve(root, "../tasks-other/reference.patch"))).toBe(false);
  });
});

describe("runs query", () => {
  it("whitelists sort, group, direction, split and outcomes and parses repeated params", () => {
    expect(parseRunsQuery({ group: "__proto__", sort: "id; DROP TABLE runs", dir: "ASC",
      page: "-4", split: "held-out", outcome: "constructor" })).toMatchObject({
      group: "experiments", sort: "started", dir: "desc", page: 1, split: "", outcome: "",
    });
    expect(parseRunsQuery({ sort: ["rounds", "model"], group: "all", dir: "asc", page: "99",
      split: "heldout", outcome: "infrastructure_error" })).toMatchObject({
      group: "all", sort: "rounds", dir: "asc", page: 99, split: "heldout", outcome: "infrastructure_error",
    });
    expect(parseComparison({ a: "unknown", b: "exp-mcp" })).toEqual({ a: "baseline-v1", b: "exp-mcp" });
    expect(parseComparison({ a: "exp-retrieval", b: "exp-retrieval-prompt" })).toEqual({
      a: "exp-retrieval", b: "exp-retrieval-prompt",
    });
  });

  it("paginates 50 at a time, breaks sort ties by newest then id, and clamps out-of-range pages", () => {
    const rows = Array.from({ length: 51 }, (_, i) => run({
      id: String(i).padStart(2, "0"), task_id: "task-" + i,
      started_at: i === 50 ? "2026-12-02T12:00:00Z" : "2026-12-01T12:00:00Z",
    }));
    const attempts = annotateAttempts(rows.reverse());
    const first = runsPage(attempts, parseRunsQuery({ sort: "rounds", dir: "asc" }));
    expect(first.rows).toHaveLength(50);
    expect(first.rows.slice(0, 3).map((row) => row.id)).toEqual(["50", "00", "01"]);
    expect(runsPage(attempts, parseRunsQuery({ page: "100" }))).toMatchObject({ page: 2, rows: [{ id: "49" }] });
    expect(clampPage(0, 0)).toBe(1);
  });

  it("accepts only UUID-shaped run IDs", () => {
    expect(validRunId("82205de2-4658-4684-98f5-0f25b2af0c14")).toBe(true);
    expect(validRunId("../runs")).toBe(false);
    expect(validRunId("82205de2-4658-4684-98f5-0f25b2af0c14\n")).toBe(false);
  });
});

it("strips opaque provider metadata at every depth and redacts database URLs", () => {
  const calls = [{
    id: "1", name: "read_file", extraContent: { thought_signature: "secret" },
    arguments: { path: "path.py", extraContent: { opaque: "secret" }, thoughtSignature: "secret" },
  }];
  expect(toolCalls(calls)).toEqual([{ id: "1", name: "read_file", arguments: { path: "path.py" } }]);
  expect(displayData({ calls, output: "postgres://user:pass@localhost/db and exact value" }, "exact value"))
    .toEqual({ calls: [{ id: "1", name: "read_file", arguments: { path: "path.py" } }],
      output: "[redacted] and [redacted]" });
});
