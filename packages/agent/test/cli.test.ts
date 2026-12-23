import { basename } from "node:path";
import type { RunResult } from "@repo-fixer/core";
import type { Database, LoadedTask } from "@repo-fixer/harness";
import type { LlmClient } from "@repo-fixer/llm";
import { afterEach, expect, test, vi } from "vitest";
import type { AgentResult } from "../src/agent.js";
import { main } from "../src/cli.js";
import type { CliDeps } from "../src/cli.js";
import { recordAgentRun } from "../src/record.js";

const config = {
  maxRounds: 12,
  maxConsecutiveToolErrors: 6,
  roundWarning: false,
  runTests: false,
  toolMode: "direct" as const,
};
const result: AgentResult = {
  patch: "candidate patch",
  stopReason: "submitted",
  rounds: 2,
  tokensIn: 23,
  tokensOut: 8,
  modelCalls: 1,
  cachedCalls: 1,
  steps: [
    {
      round: 1,
      text: "private model output",
      toolCalls: [
        { id: "read", name: "read_file", arguments: { path: "app.py" } },
      ],
      toolResults: [
        {
          toolCallId: "read",
          name: "read_file",
          content: "example",
          isError: false,
        },
      ],
      tokens: {
        input: 12,
        output: 4,
        cumulativeInput: 12,
        cumulativeOutput: 4,
      },
    },
  ],
  promptVersion: "v1",
  config,
};

function taskFixture(
  id: string,
  split: LoadedTask["split"] = "dev",
): LoadedTask {
  return {
    id,
    split,
    language: "python",
    category: "example",
    difficulty: "easy",
    testCommand: ["pytest"],
    targetTest: "test.py::test_example",
    restorePaths: ["tests"],
    repoDir: "repo",
    issuePath: "issue.md",
    referencePatchPath: "reference.patch",
  };
}

function verdict(task: LoadedTask, resolved = true): RunResult {
  return {
    taskId: task.id,
    resolved,
    targetPassed: resolved,
    suitePassed: resolved,
    durationMs: 10,
    output: "test output",
  };
}

function fixture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const order: string[] = [];
  const llm = {
    complete: vi
      .fn<LlmClient["complete"]>()
      .mockRejectedValue(new Error("Unexpected completion")),
  };
  const db = {
    upsertTask: vi.fn<Database["upsertTask"]>(),
    recordRun: vi.fn<Database["recordRun"]>().mockImplementation(async () => {
      order.push("recordRun");
      return "run-id";
    }),
    recordSteps: vi
      .fn<Database["recordSteps"]>()
      .mockImplementation(async () => {
        order.push("recordSteps");
      }),
    recordError: vi.fn<Database["recordError"]>().mockResolvedValue("error-id"),
    startRun: vi.fn<Database["startRun"]>(async () => {
      order.push("startRun");
      return "live-id";
    }),
    recordStep: vi.fn<Database["recordStep"]>(async () => {
      order.push("recordStep");
    }),
    finishRun: vi.fn<Database["finishRun"]>(async () => {
      order.push("finishRun");
    }),
    failRun: vi.fn<Database["failRun"]>(async () => {
      order.push("failRun");
    }),
    getRun: vi.fn<Database["getRun"]>(),
    close: vi.fn<Database["close"]>().mockResolvedValue(undefined),
  };
  const deps = {
    loadTask: vi
      .fn<NonNullable<CliDeps["loadTask"]>>()
      .mockImplementation(async (path) => {
        const id = basename(path);
        return taskFixture(id, id === "held" ? "heldout" : "dev");
      }),
    runAgent: vi
      .fn<NonNullable<CliDeps["runAgent"]>>()
      .mockImplementation(async () => {
        order.push("runAgent");
        return result;
      }),
    runTask: vi
      .fn<NonNullable<CliDeps["runTask"]>>()
      .mockImplementation(async (task) => {
        order.push("runTask");
        return verdict(task);
      }),
    createClient: vi
      .fn<NonNullable<CliDeps["createClient"]>>()
      .mockImplementation(() => {
        order.push("createClient");
        return llm;
      }),
    createDatabase: vi
      .fn<NonNullable<CliDeps["createDatabase"]>>()
      .mockReturnValue(db),
    readdir: vi.fn<NonNullable<CliDeps["readdir"]>>().mockResolvedValue([
      { name: "z-last", isDirectory: () => true },
      { name: "held", isDirectory: () => true },
      { name: "readme.md", isDirectory: () => false },
      { name: "a-first", isDirectory: () => true },
    ]),
    stdout: (line: string) => {
      if (line.startsWith("Quota guard")) order.push("quota");
      stdout.push(line);
    },
    stderr: (line: string) => {
      stderr.push(line);
    },
  };
  return { deps, db, llm, order, stdout, stderr };
}

afterEach(() => vi.unstubAllEnvs());

test.each(["llm_error", "submitted"] as const)("only includes a redacted JSON cause for llm_error (%s)", async (stopReason) => {
  const { deps, stdout } = fixture();
  const secret = "fake-example-provider-key";
  vi.stubEnv("LLM_API_KEY", secret);
  deps.runAgent.mockResolvedValueOnce({
    ...result,
    stopReason,
    errorMessage: `Provider refused ${secret} ${"x".repeat(500)}`,
  });
  expect(await main(["run", "--task", "a-first", "--no-db", "--json"], deps)).toBe(stopReason === "llm_error" ? 2 : 0);
  const summary = JSON.parse(stdout[0]);
  if (stopReason === "llm_error") {
    expect(summary.errorMessage).toMatch(/^Provider refused \[redacted\]/);
    expect(summary.errorMessage).toHaveLength(200);
    expect(stdout[0]).not.toContain(secret);
  } else {
    expect(summary).not.toHaveProperty("errorMessage");
  }
});

test.each([
  { resolved: true, failure: null, exitCode: 0 },
  { resolved: false, failure: "target_failed" as const, exitCode: 1 },
])("reports JSON grading failure $failure", async ({ resolved, failure, exitCode }) => {
  const { deps, stdout } = fixture();
  deps.runTask.mockImplementationOnce(async (task) => ({
    ...verdict(task, resolved),
    failure: failure ?? undefined,
  }));

  expect(await main(["run", "--task", "a-first", "--no-db", "--json"], deps)).toBe(exitCode);
  expect(stdout).toHaveLength(1);
  expect(JSON.parse(stdout[0])).toMatchObject({ resolved, failure });
});

test("live mode records redacted steps before grading and returns the same run id", async () => {
  const { deps, db, order, stdout } = fixture();
  const secret = "private-example-key";
  vi.stubEnv("LLM_API_KEY", secret);
  deps.runAgent.mockImplementationOnce(async ({ onStep }) => {
    order.push("runAgent");
    const step = {
      ...result.steps[0],
      text: secret,
      toolCalls: [
        { ...result.steps[0].toolCalls[0], arguments: { path: secret } },
      ],
      toolResults: [{ ...result.steps[0].toolResults[0], content: secret }],
    };
    expect(onStep).toBeTypeOf("function");
    await onStep?.(step);
    return result;
  });
  expect(
    await main(["run", "--task", "a-first", "--live", "--json"], deps),
  ).toBe(0);
  expect(order).toEqual([
    "createClient",
    "startRun",
    "runAgent",
    "recordStep",
    "runTask",
    "finishRun",
  ]);
  expect(db.recordStep).toHaveBeenCalledWith(
    "live-id",
    expect.objectContaining({
      text: "[redacted]",
      toolCalls: [
        expect.objectContaining({ arguments: { path: "[redacted]" } }),
      ],
      toolResults: [expect.objectContaining({ content: "[redacted]" })],
    }),
  );
  expect(db.finishRun).toHaveBeenCalledWith(
    "live-id",
    expect.objectContaining({ resolved: true }),
    expect.anything(),
  );
  expect(db.recordRun).not.toHaveBeenCalled();
  expect(db.recordSteps).not.toHaveBeenCalled();
  expect(JSON.parse(stdout[0])).toMatchObject({ runId: "live-id" });
});

test("live mode updates the started run on error", async () => {
  const { deps, db, stdout } = fixture();
  deps.runAgent.mockRejectedValueOnce(new Error("could not run"));
  expect(
    await main(["run", "--task", "a-first", "--live", "--json"], deps),
  ).toBe(2);
  expect(db.failRun).toHaveBeenCalledWith(
    "live-id",
    expect.any(Error),
    expect.anything(),
  );
  expect(db.recordError).not.toHaveBeenCalled();
  expect(JSON.parse(stdout[0])).toMatchObject({ runId: "live-id" });
});

test.each([
  {
    command: "run with --no-db",
    args: ["run", "--task", "a-first", "--live", "--no-db"],
  },
  { command: "run-dev", args: ["run-dev", "--live"] },
  { command: "fix-issue", args: ["fix-issue", "--live"] },
])("rejects --live on $command", async ({ args }) => {
  const { deps, stderr } = fixture();
  expect(await main(args, deps)).toBe(2);
  expect(stderr.join(" ")).toContain("--live");
  expect(deps.runAgent).not.toHaveBeenCalled();
  expect(deps.createDatabase).not.toHaveBeenCalled();
});
const single = ["run", "--task", "sample"];

test("blocks held-out tasks before constructing clients or running the agent", async () => {
  const { deps, stderr } = fixture();
  expect(await main(["run", "--task", "held"], deps)).toBe(2);
  expect(stderr.join("\n")).toContain("held out");
  expect(deps.createClient).not.toHaveBeenCalled();
  expect(deps.createDatabase).not.toHaveBeenCalled();
  expect(deps.runAgent).not.toHaveBeenCalled();
});

test("allows a held-out task only with the single-run override", async () => {
  const { deps } = fixture();
  expect(await main(["run", "--task", "held", "--allow-held-out"], deps)).toBe(
    0,
  );
  expect(deps.runAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      task: expect.objectContaining({ id: "held", split: "heldout" }),
    }),
  );
  expect(await main(["run-dev", "--allow-held-out"], deps)).toBe(2);
});

test("runs dev tasks one at a time in id order", async () => {
  const { deps, order, stdout } = fixture();
  expect(await main(["run-dev", "--no-db"], deps)).toBe(0);
  expect(deps.runAgent.mock.calls.map(([input]) => input.task.id)).toEqual([
    "a-first",
    "z-last",
  ]);
  expect(order).toEqual([
    "quota",
    "createClient",
    "runAgent",
    "runTask",
    "runAgent",
    "runTask",
  ]);
  expect(stdout.slice(1).map((line) => line.split(" ")[0])).toEqual([
    "a-first",
    "z-last",
  ]);
  expect(deps.createDatabase).not.toHaveBeenCalled();
});

test.each([true, false])(
  "maps resolved=%s to the correct exit code",
  async (resolved) => {
    const { deps, stdout } = fixture();
    deps.runTask.mockResolvedValue(verdict(taskFixture("sample"), resolved));
    expect(await main([...single, "--no-db"], deps)).toBe(resolved ? 0 : 1);
    expect(stdout.at(-1)).toContain(`resolved=${resolved}`);
  },
);

test("treats usage errors and grader infrastructure verdicts as exit 2", async () => {
  const { deps } = fixture();
  for (const argv of [
    [],
    ["run"],
    [...single, "--prompt", "v5"],
    [...single, "--max-rounds", "0"],
  ]) {
    expect(await main(argv, deps)).toBe(2);
  }
  expect(deps.createClient).not.toHaveBeenCalled();
  deps.runTask.mockResolvedValue({
    ...verdict(taskFixture("sample"), false),
    failure: "error",
  });
  expect(await main([...single, "--no-db"], deps)).toBe(2);
});

test.for([single, ["run-dev"]])(
  "passes --tools mcp through and records the tool mode for %j",
  async (args) => {
    const { deps, db } = fixture();
    const mcpConfig = { ...config, toolMode: "mcp" as const };
    deps.runAgent.mockResolvedValue({ ...result, config: mcpConfig });
    expect(await main([...args, "--tools", "mcp"], deps)).toBe(0);
    expect(deps.runAgent).toHaveBeenCalled();
    for (const [options] of deps.runAgent.mock.calls) {
      expect(options.toolMode).toBe("mcp");
    }
    expect(db.recordRun).toHaveBeenCalled();
    for (const [, , meta] of db.recordRun.mock.calls) {
      expect(meta?.config).toEqual(mcpConfig);
    }
  },
);

test("rejects an invalid tool mode as a usage error", async () => {
  const { deps, stderr } = fixture();
  expect(await main([...single, "--tools", "foo"], deps)).toBe(2);
  expect(stderr.join("\n")).toContain("--tools must be direct or mcp.");
  expect(stderr.join("\n")).toContain("[--tools direct|mcp]");
  expect(deps.createClient).not.toHaveBeenCalled();
});

test.for([single, ["run-dev"]])(
  "passes --run-tests through and records the setting for %j",
  async (args) => {
    const { deps, db } = fixture();
    const enabledConfig = { ...config, runTests: true };
    deps.runAgent.mockResolvedValue({ ...result, config: enabledConfig });
    expect(await main([...args, "--prompt", "v3", "--run-tests"], deps)).toBe(
      0,
    );
    for (const [options] of deps.runAgent.mock.calls) {
      expect(options).toMatchObject({
        runTests: true,
        prompt: { version: "v3" },
      });
    }
    for (const [, , meta] of db.recordRun.mock.calls) {
      expect(meta?.config).toEqual(enabledConfig);
    }
  },
);

test("grades and records a partial patch after an LLM failure, then exits 2", async () => {
  const { deps, db, stderr } = fixture();
  deps.runAgent.mockResolvedValue({ ...result, stopReason: "llm_error" });
  expect(await main(single, deps)).toBe(2);
  expect(deps.runTask).toHaveBeenCalledWith(
    taskFixture("sample"),
    result.patch,
  );
  expect(db.recordRun).toHaveBeenCalledWith(
    taskFixture("sample"),
    verdict(taskFixture("sample")),
    expect.objectContaining({ stopReason: "llm_error" }),
  );
  expect(stderr).toContain("Model request failed for sample.");
});

test.each([
  { args: single, flags: [], chunker: "ast", corpus: "benchmark" },
  { args: ["run-dev"], flags: ["--retrieval-chunker", "naive", "--retrieval-corpus", "pooled"], chunker: "naive", corpus: "pooled" },
] as const)("passes retrieval flags through and records them for $args", async ({ args, flags, chunker, corpus }) => {
  const { deps, db } = fixture();
  const retrieval = { enabled: true as const, chunker, corpus };
  const enabledConfig = { ...config, retrieval };
  deps.runAgent.mockResolvedValue({ ...result, config: enabledConfig });
  expect(await main([...args, "--retrieval", ...flags], deps)).toBe(0);
  for (const [options] of deps.runAgent.mock.calls)
    expect(options.retrieval).toEqual({ chunker, corpus });
  for (const [, , meta] of db.recordRun.mock.calls)
    expect(meta?.config).toEqual(enabledConfig);
});

test("leaves retrieval out of default agent options and all default recorded configs", async () => {
  const { deps, db } = fixture();
  expect(await main(single, deps)).toBe(0);
  expect(deps.runAgent.mock.calls[0][0]).not.toHaveProperty("retrieval");
  expect(db.recordRun.mock.calls[0][2]?.config).toEqual(config);
});

test.for([single, ["run-dev"]])(
  "allows prompt v4 with retrieval for %j",
  async (args) => {
    const { deps } = fixture();
    expect(await main([...args, "--prompt", "v4", "--retrieval"], deps)).toBe(0);
    expect(deps.runAgent).toHaveBeenCalled();
    for (const [options] of deps.runAgent.mock.calls) {
      expect(options).toMatchObject({
        prompt: { version: "v4" },
        retrieval: { chunker: "ast", corpus: "benchmark" },
      });
    }
  },
);

test.for([single, ["run-dev"]])(
  "rejects prompt v4 without retrieval for %j",
  async (args) => {
    const { deps, stderr } = fixture();
    expect(await main([...args, "--prompt", "v4"], deps)).toBe(2);
    expect(stderr.join("\n")).toContain("--prompt v4 requires --retrieval.");
    expect(stderr.join("\n")).toContain("[--prompt v1|v2|v3|v4]");
    expect(deps.runAgent).not.toHaveBeenCalled();
    expect(deps.createClient).not.toHaveBeenCalled();
  },
);

test("still rejects unknown prompt versions with retrieval enabled", async () => {
  const { deps, stderr } = fixture();
  expect(await main([...single, "--prompt", "v5", "--retrieval"], deps)).toBe(2);
  expect(stderr.join("\n")).toContain('Unknown prompt version "v5"');
  expect(deps.runAgent).not.toHaveBeenCalled();
});

test("keeps prompt v4 unavailable to fix-issue", async () => {
  const { deps, stderr } = fixture();
  expect(
    await main(
      [
        "fix-issue",
        "--issue",
        "https://github.com/example/project/issues/1",
        "--prompt",
        "v4",
      ],
      deps,
    ),
  ).toBe(2);
  expect(stderr.join("\n")).toContain('Unknown prompt version "v4"');
  expect(deps.runAgent).not.toHaveBeenCalled();
});

test("includes retrieval in live start and finish metadata", async () => {
  const { deps, db } = fixture();
  const retrieval = { enabled: true as const, chunker: "ast" as const, corpus: "benchmark" };
  deps.runAgent.mockResolvedValue({ ...result, config: { ...config, retrieval } });
  expect(await main([...single, "--retrieval", "--live"], deps)).toBe(0);
  expect(db.startRun.mock.calls[0][1]?.config).toMatchObject({ retrieval });
  expect(db.finishRun.mock.calls[0][2]?.config).toMatchObject({ retrieval });
});

test.each([
  ["--retrieval-chunker", "ast"],
  ["--retrieval-corpus", "benchmark"],
  ["--retrieval", "--retrieval-chunker", "other"],
  ["--retrieval", "--retrieval-corpus", " "],
].map((flags) => ({ flags })))("rejects invalid retrieval flags $flags and shows usage", async ({ flags }) => {
  const { deps, stderr } = fixture();
  expect(await main([...single, ...flags], deps)).toBe(2);
  expect(stderr.join("\n")).toContain("[--retrieval [--retrieval-chunker naive|ast] [--retrieval-corpus <name>]]");
  expect(deps.runAgent).not.toHaveBeenCalled();
});

test("grades then records the run and its steps with the effective metadata", async () => {
  const { deps, db, llm, order, stdout } = fixture();
  vi.stubEnv("LLM_MODEL", "configured-model");
  expect(
    await main(
      [
        ...single,
        "--prompt",
        "v2",
        "--round-warning",
        "--max-rounds",
        "3",
        "--namespace",
        "comparison",
      ],
      deps,
    ),
  ).toBe(0);
  expect(order).toEqual([
    "quota",
    "createClient",
    "runAgent",
    "runTask",
    "recordRun",
    "recordSteps",
  ]);
  expect(deps.createClient).toHaveBeenCalledWith();
  expect(deps.runAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      llm,
      maxRounds: 3,
      roundWarning: true,
      prompt: expect.objectContaining({ version: "v2" }),
    }),
  );
  expect(db.recordRun).toHaveBeenCalledWith(
    taskFixture("sample"),
    verdict(taskFixture("sample")),
    {
      patch: result.patch,
      namespace: "comparison",
      model: "configured-model",
      promptVersion: result.promptVersion,
      stopReason: "submitted",
      rounds: 2,
      tokensIn: 23,
      tokensOut: 8,
      modelCalls: 1,
      cachedCalls: 1,
      config,
    },
  );
  expect(db.recordSteps).toHaveBeenCalledWith("run-id", [
    {
      idx: 1,
      type: "agent_round",
      content: { cumulativeInput: 12, cumulativeOutput: 4 },
      text: result.steps[0].text,
      toolCalls: result.steps[0].toolCalls,
      toolResults: result.steps[0].toolResults,
      tokensIn: 12,
      tokensOut: 4,
    },
  ]);
  expect(stdout.at(-1)).toContain(
    "rounds=2 tokens=23 in/8 out model=1 cached=1",
  );
  expect(stdout.join("\n")).not.toContain("private model output");
  expect(db.close).toHaveBeenCalledOnce();
});

test("records an error and continues to grade the remaining dev tasks", async () => {
  const { deps, db, stdout, stderr } = fixture();
  deps.runAgent.mockRejectedValueOnce(new Error("Agent failed"));
  expect(await main(["run-dev"], deps)).toBe(2);
  expect(db.recordError).toHaveBeenCalledWith(
    taskFixture("a-first"),
    expect.any(Error),
    expect.objectContaining({ namespace: "agent" }),
  );
  expect(deps.runTask).toHaveBeenCalledExactlyOnceWith(
    taskFixture("z-last"),
    result.patch,
  );
  expect(stdout.slice(1).map((line) => line.split(" ")[0])).toEqual([
    "a-first",
    "z-last",
  ]);
  expect(stderr.join("\n")).toContain("a-first failed: Error: Agent failed");
  expect(db.close).toHaveBeenCalledOnce();
});

test("returns the committed run id and reports step recording failures", async () => {
  const { db } = fixture();
  const report = vi.fn();
  const task = taskFixture("sample");
  db.recordSteps.mockRejectedValueOnce(new Error("Step insert failed"));
  await expect(
    recordAgentRun({ db, onStepError: report }, task, verdict(task), result, {
      namespace: "comparison",
      model: "configured-model",
    }),
  ).resolves.toBe("run-id");
  expect(report).toHaveBeenCalledExactlyOnceWith(
    "Could not record steps for run run-id: Error: Step insert failed",
  );
});

test("the CLI keeps the run id and exits 2 when steps cannot be recorded", async () => {
  const { deps, db, stdout, stderr } = fixture();
  db.recordSteps.mockRejectedValueOnce(new Error("Step insert failed"));
  expect(await main(single, deps)).toBe(2);
  expect(stdout.at(-1)).toContain("run=run-id");
  expect(stderr.join("\n")).toContain("Could not record steps");
  expect(db.recordError).not.toHaveBeenCalled();
});

test("redacts secrets in diagnostics, run output, and nested step data", async () => {
  const { deps, db, stdout, stderr } = fixture();
  const apiKey = "my-agent-secret";
  const password = "db-password";
  const url = `postgres://user:${password}@localhost/development`;
  const sensitive = `${apiKey} ${url} ${password}`;
  vi.stubEnv("LLM_API_KEY", apiKey);
  vi.stubEnv("DATABASE_URL", url);
  deps.runAgent
    .mockRejectedValueOnce(new Error(sensitive))
    .mockResolvedValueOnce({
      ...result,
      patch: sensitive,
      steps: [
        {
          ...result.steps[0],
          text: sensitive,
          toolCalls: [
            {
              id: "read",
              name: "read_file",
              arguments: { nested: [sensitive], [apiKey]: url },
            },
          ],
          toolResults: [
            {
              toolCallId: "read",
              name: "read_file",
              content: sensitive,
              isError: false,
            },
          ],
        },
      ],
    });
  deps.runTask.mockResolvedValue({
    ...verdict(taskFixture("z-last")),
    output: sensitive,
  });
  expect(await main(["run-dev", "--json"], deps)).toBe(2);
  expect(
    stdout.map((line) => JSON.parse(line)).map(({ taskId }) => taskId),
  ).toEqual(["a-first", "z-last"]);
  const recorded = JSON.stringify({
    runs: db.recordRun.mock.calls,
    steps: db.recordSteps.mock.calls,
    errors: db.recordError.mock.calls.map(([, error]) => String(error)),
  });
  for (const secret of [apiKey, url, password, "postgres://"]) {
    expect([...stdout, ...stderr, recorded].join("\n")).not.toContain(secret);
  }
  expect(recorded).toContain("[redacted]");
});

test("prints the quota once before calling the agent", async () => {
  const { deps, order, stdout } = fixture();
  vi.stubEnv("LLM_REQUESTS_PER_DAY", "80");
  expect(await main(["run-dev", "--no-db"], deps)).toBe(0);
  expect(stdout.filter((line) => line.startsWith("Quota guard:"))).toEqual([
    "Quota guard: planned tasks=2 max rounds=12 worst-case requests=24 daily limit=80",
  ]);
  expect(order.indexOf("quota")).toBeLessThan(order.indexOf("runAgent"));
});
