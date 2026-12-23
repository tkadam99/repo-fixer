import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// Vitest loads the source. The scripts project type-checks it outside the agent rootDir.
const scriptPath = "../../../scripts/ci-compare.js";
const { main } = (await import(scriptPath)) as {
  main(args: string[], deps: {
    readText: (path: string) => Promise<string>;
    stdout: (text: string) => void;
    stderr: (line: string) => void;
  }): Promise<number>;
};

const resolved = {
  resolved: true,
  stopReason: "submitted",
  failure: null,
  rounds: 4,
  tokensIn: 80,
  tokensOut: 20,
  modelCalls: 2,
  cachedCalls: 2,
  attempts: 1,
  inconclusive: false,
};
const unresolved = { ...resolved, resolved: false, failure: "target_failed" };
const inconclusive = { ...unresolved, stopReason: "llm_error", inconclusive: true, attempts: 2 };

function results(tasks: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-14T00:00:00.000Z",
    commit: "a".repeat(40),
    settings: {
      model: "test-model",
      prompt: "v3",
      runTests: true,
      tools: "direct",
      maxRounds: 15,
      taskIds: Object.keys(tasks),
    },
    tasks,
  };
}

async function compare(baseline: unknown, candidate: unknown, flags: string[] = []) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const inputs = new Map([["baseline.json", baseline], ["candidate.json", candidate]]);
  const code = await main([
    "--baseline", "baseline.json", "--new", "candidate.json", ...flags,
  ], {
    readText: async (path) => {
      const input = inputs.get(path);
      if (input === undefined) throw new Error("private file path");
      return typeof input === "string" ? input : JSON.stringify(input);
    },
    stdout: (text) => stdout.push(text),
    stderr: (line) => stderr.push(line),
  });
  const report = stdout.join("");
  if (code !== 2) {
    const n = Object.keys((candidate as ReturnType<typeof results>).tasks).length;
    expect(report).toContain(`Smoke test of ${n} tasks with one run each. This is a regression check, not a statistical result.\n`);
    expect(stderr).toEqual([]);
  }
  return { code, report, stderr };
}

test("identical results pass with resolution counts and no warnings", async () => {
  const input = results({ "py-one": resolved });
  const { code, report } = await compare(input, input);
  expect(code).toBe(0);
  expect(report).toContain("\nPASS\n");
  expect(report).toContain("Resolved in baseline 1/1 versus new 1/1.");
  expect(report).not.toContain("## Warnings");
  expect(report).not.toContain("## Attempt notes");
});

test("reports only new attempt causes and escapes them without changing the verdict", async () => {
  const baseline = results({ "py-one": { ...resolved, errors: ["Earlier cause"] } });
  const candidate = results({ "py-one": { ...resolved, errors: ["First | cause", "Second <cause>"] } });
  const { code, report } = await compare(baseline, candidate);
  expect(code).toBe(0);
  expect(report).toContain("## Attempt notes\n\n- py-one: First \\| cause\n- py-one: Second \\<cause\\>");
  expect(report).not.toContain("Earlier cause");
  const empty = await compare(baseline, results({ "py-one": { ...resolved, errors: [] } }));
  expect(empty.report).not.toContain("## Attempt notes");
});

test.each(["not an array", null, [42], ["one", "two", "three"], ["x".repeat(201)]].map(
  (errors) => ({ errors }),
))("rejects malformed attempt causes $errors", async ({ errors }) => {
  const { code, report, stderr } = await compare(
    results({ "py-one": resolved }),
    results({ "py-one": { ...resolved, errors } }),
  );
  expect(code).toBe(2);
  expect(report).toBe("");
  expect(stderr[0]).toContain("malformed task");
});

test("a regression gives exit 1 and names the task and changed failure category", async () => {
  const { code, report } = await compare(results({ "py-one": resolved }), results({ "py-one": unresolved }));
  expect(code).toBe(1);
  expect(report).toContain("\nFAIL regression\n");
  expect(report).toContain("| py-one | resolved | unresolved | 4 to 4 | 100 to 100 (0.0%) | none to target_failed | REGRESSION |");
});

test("an inconclusive candidate result gives exit 3", async () => {
  const { code, report } = await compare(results({ "py-one": resolved }), results({ "py-one": inconclusive }));
  expect(code).toBe(3);
  expect(report).toContain("\nINCONCLUSIVE\n");
  expect(report).toContain("| inconclusive |");
});

test("regression takes priority over an inconclusive result", async () => {
  const { code, report } = await compare(
    results({ "py-one": resolved, "py-two": resolved }),
    results({ "py-one": unresolved, "py-two": inconclusive }),
  );
  expect(code).toBe(1);
  expect(report).toContain("| REGRESSION |");
  expect(report).toContain("| inconclusive |");
});

test("a missing task gives exit 3 and a new-only task is informational", async () => {
  const baseline = results({ "py-one": resolved });
  const missing = await compare(baseline, results({ "py-two": resolved }));
  expect(missing.code).toBe(3);
  expect(missing.report).toContain("| missing |");
  expect(missing.report).toContain("| new task |");
  expect((await compare(baseline, results({ "py-one": resolved, "py-two": resolved }))).code).toBe(0);
});

test("an unreliable baseline does not create a regression", async () => {
  const { code, report } = await compare(
    results({ "py-one": { ...resolved, inconclusive: true } }),
    results({ "py-one": unresolved }),
  );
  expect(code).toBe(3);
  expect(report).toContain("| baseline unreliable |");
});

test("an improvement alone passes", async () => {
  const { code, report } = await compare(results({ "py-one": unresolved }), results({ "py-one": resolved }));
  expect(code).toBe(0);
  expect(report).toContain("| improved |");
});

test("token and round warnings preserve exit 0 and use their specified subsets", async () => {
  const { code, report } = await compare(
    results({ "py-one": resolved, "py-two": unresolved }),
    results({ "py-one": { ...resolved, rounds: 6, tokensOut: 80 }, "py-two": unresolved,
      "py-three": { ...resolved, rounds: 100, tokensOut: 1_000 } }),
  );
  expect(code).toBe(0);
  expect(report).toContain("Total tokens rose from 200 to 260 (+30.0%) across shared tasks.");
  expect(report).toContain("Average rounds rose from 4.00 to 6.00 (+50.0%) across 1 task resolved in both files.");
  const baseline = results({ "py-one": resolved });
  const candidate = results({ "py-one": { ...resolved, rounds: 6, tokensOut: 80 } });
  const relaxed = await compare(baseline, candidate, ["--token-tolerance", "0.6", "--round-tolerance", "0.5"]);
  expect(relaxed.report).not.toContain("## Warnings");
});

test("lists each changed setting and reports commits as information", async () => {
  const baseline = results({ "py-one": resolved });
  const candidate = {
    ...baseline,
    commit: "b".repeat(40),
    settings: {
      model: "second", prompt: "v2", runTests: false, tools: "mcp", maxRounds: 9,
      taskIds: ["py-one", "py-two"],
    },
  };
  const { code, report } = await compare(baseline, candidate);
  expect(code).toBe(0);
  for (const key of Object.keys(baseline.settings)) {
    expect(report).toContain(`Setting ${key} changed from `);
  }
  expect(report).toContain('Setting model changed from "test-model" to "second".');
  expect(report).toContain("Commit (information only)");
  expect(report).not.toContain("Setting commit changed");
});

test.each([
  ["wrong version", { ...results({}), schemaVersion: 2 }, "schemaVersion 1"],
  ["malformed task", results({ "py-one": { ...resolved, rounds: "secret content" } }), "malformed task"],
  ["invalid JSON", '{"private": "secret content",', "not valid JSON"],
  ["unreadable file", undefined, "Could not read the new results file"],
])("rejects %s without showing input contents", async (_name, input, reason) => {
  const { code, report, stderr } = await compare(results({ "py-one": resolved }), input);
  expect(code).toBe(2);
  expect(report).toBe("");
  expect(stderr).toHaveLength(1);
  expect(stderr[0]).toContain(reason);
  expect(stderr[0]).not.toMatch(/secret content|private file path/);
});

test.each([
  ["--other"], ["--token-tolerance", "0"], ["--round-tolerance", "Infinity"],
].map((flags) => ({ flags })))("rejects invalid flags $flags", async ({ flags }) => {
  const input = results({ "py-one": resolved });
  const { code, report, stderr } = await compare(input, input, flags);
  expect(code).toBe(2);
  expect(report).toBe("");
  expect(stderr).toHaveLength(1);
});

test("writes the same Markdown to a new file and refuses to overwrite it", async () => {
  const root = await mkdtemp(join(tmpdir(), "repo-fixer-ci-compare-"));
  try {
    const path = join(root, "nested", "report.md");
    const input = results({ "py-one": resolved });
    const written = await compare(input, input, ["--md-out", path]);
    expect(written.code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(written.report);
    await writeFile(path, "keep this\n", "utf8");
    const refused = await compare(input, input, ["--md-out", path]);
    expect(refused).toEqual({ code: 2, report: "", stderr: ["Markdown output file already exists."] });
    expect(await readFile(path, "utf8")).toBe("keep this\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
