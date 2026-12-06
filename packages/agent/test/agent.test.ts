import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTask, runTask, runWorkspaceSuite } from "@repo-fixer/harness";
import type { LoadedTask } from "@repo-fixer/harness";
import type { CompleteResponse, LlmClient, ToolCall } from "@repo-fixer/llm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaultPrompt, runAgent, startSession } from "../src/index.js";
import { createToolbox } from "@repo-fixer/tools";

vi.setConfig({ testTimeout: 60_000 });
vi.mock(import("@repo-fixer/harness"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, runWorkspaceSuite: vi.fn(original.runWorkspaceSuite) };
});

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "repo-fixer-agent-test-"));
});

afterEach(async () => {
  try {
    expect(
      (await readdir(tmpRoot)).filter((name) =>
        name.startsWith("repo-fixer-ws-"),
      ),
    ).toEqual([]);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

async function fixture(): Promise<LoadedTask> {
  const repoDir = join(tmpRoot, "repo");
  const issuePath = join(tmpRoot, "issue.md");
  await mkdir(join(repoDir, "tests"), { recursive: true });
  await Promise.all([
    writeFile(join(repoDir, "main.py"), "value = 1\n"),
    writeFile(join(repoDir, "tests", "test_main.py"), "assert True\n"),
    writeFile(issuePath, "Change the value to 2.\n"),
  ]);
  return {
    id: "sample",
    language: "python",
    category: "example",
    difficulty: "easy",
    split: "dev",
    testCommand: ["pytest"],
    targetTest: "tests/test_main.py",
    restorePaths: ["tests"],
    repoDir,
    issuePath,
    referencePatchPath: join(tmpRoot, "reference.patch"),
  };
}

function tool(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): ToolCall {
  return { id, name, arguments: args };
}

function completion(toolCalls: ToolCall[], cached = false): CompleteResponse {
  return {
    text: "",
    toolCalls,
    finishReason: toolCalls.length ? "tool_calls" : "stop",
    usage: { inputTokens: 12, outputTokens: 3 },
    cached,
    latencyMs: 0,
    totalMs: 0,
  };
}

function scriptedClient(...script: (CompleteResponse | Error)[]) {
  const requests: Parameters<LlmClient["complete"]>[0][] = [];
  const complete = vi
    .fn<LlmClient["complete"]>()
    .mockImplementation(async (request) => {
      requests.push(structuredClone(request));
      const next = script.shift();
      if (next === undefined) throw new Error("Fake client script exhausted");
      if (next instanceof Error) throw next;
      return next;
    });
  return { complete, requests };
}

const edit = tool("edit", "edit_file", {
  path: "main.py",
  old_string: "value = 1",
  new_string: "value = 2",
});
const submit = tool("submit", "submit");

test("stops with an empty patch when the model returns no tool calls", async () => {
  const llm = scriptedClient({
    ...completion([]),
    text: "I could not find the cause.",
  });
  const result = await runAgent({ task: await fixture(), llm, tmpRoot });
  expect(result).toMatchObject({
    patch: "",
    stopReason: "no_tool_calls",
    rounds: 1,
    modelCalls: 1,
    cachedCalls: 0,
    promptVersion: "v1",
  });
  expect(result.steps).toMatchObject([
    {
      round: 1,
      text: "I could not find the cause.",
      toolCalls: [],
      toolResults: [],
    },
  ]);
  expect(llm.requests[0].messages[0]).toEqual({
    role: "system",
    content: defaultPrompt.text,
  });
});

test("isolates throwing and rejecting step callbacks and reports one fixed warning", async () => {
  const llm = scriptedClient(completion([edit]), completion([]));
  const onStep = vi
    .fn<NonNullable<Parameters<typeof runAgent>[0]["onStep"]>>()
    .mockImplementationOnce(() => {
      throw new Error("private callback detail");
    })
    .mockRejectedValueOnce(new Error("private callback detail"));
  const result = await runAgent({
    task: await fixture(),
    llm,
    tmpRoot,
    onStep,
  });
  expect(onStep.mock.calls.map(([step]) => step)).toEqual(result.steps);
  expect(result.stopReason).toBe("no_tool_calls");
  expect(result.patch).toContain("+value = 2");
  expect(result.stepWarning).toBe(
    "One or more live steps could not be recorded.",
  );
  expect(JSON.stringify(result)).not.toContain("private callback detail");
});

test("returns a submitted edit and preserves the full assistant tool call", async () => {
  const editWithMetadata = {
    ...edit,
    extraContent: { google: { thought_signature: "opaque" } },
  };
  const llm = scriptedClient(
    completion([editWithMetadata]),
    completion([submit]),
  );
  const prompt = { version: "test-v2", text: "Fix the value." };
  const result = await runAgent({
    task: await fixture(),
    llm,
    tmpRoot,
    prompt,
  });

  expect(result).toMatchObject({
    stopReason: "submitted",
    rounds: 2,
    promptVersion: prompt.version,
    tokensIn: 24,
    tokensOut: 6,
  });
  expect(result.patch).toContain("-value = 1\n+value = 2\n");
  expect(llm.requests[1].messages).toEqual([
    { role: "system", content: prompt.text },
    {
      role: "user",
      content:
        "Language: python\nTop-level files: main.py, tests/\n\nChange the value to 2.",
    },
    { role: "assistant", content: "", toolCalls: [editWithMetadata] },
    { role: "tool", toolCallId: "edit", content: "Edited main.py." },
  ]);
  expect(
    llm.requests.every((request) => !Object.hasOwn(request, "temperature")),
  ).toBe(true);
  expect(result.steps[0].toolCalls).toEqual([editWithMetadata]);
});

test("stops at the round limit and resets consecutive tool errors after success", async () => {
  const bad = Array.from({ length: 6 }, (_, index) =>
    tool(`bad-${index}`, "unknown"),
  );
  const list = tool("list", "list_files");
  const llm = scriptedClient(
    completion(bad.slice(0, 3)),
    completion([list, ...bad.slice(3)]),
  );
  const result = await runAgent({
    task: await fixture(),
    llm,
    tmpRoot,
    maxRounds: 2,
  });
  expect(result).toMatchObject({
    stopReason: "round_limit",
    rounds: 2,
    patch: "",
  });
  expect(result.steps[1].toolResults.map((entry) => entry.isError)).toEqual([
    false,
    true,
    true,
    true,
  ]);
  expect(llm.complete).toHaveBeenCalledTimes(2);
});

test("records a parse error and continues without echoing raw arguments", async () => {
  const bad = {
    ...tool("bad", "edit_file"),
    parseError: "Expected an object",
    rawArguments: "private payload",
  };
  const llm = scriptedClient(completion([bad]), completion([submit]));
  const result = await runAgent({ task: await fixture(), llm, tmpRoot });
  expect(result.stopReason).toBe("submitted");
  expect(llm.requests[1].messages.at(-1)).toEqual({
    role: "tool",
    toolCallId: "bad",
    content: "Invalid tool arguments: Expected an object",
  });
  expect(result.steps[0].toolResults[0]).toMatchObject({ isError: true });
});

test("stops on the fourth consecutive tool error", async () => {
  const bad = Array.from({ length: 4 }, (_, index) =>
    tool(`bad-${index}`, "unknown"),
  );
  const llm = scriptedClient(completion(bad));
  const result = await runAgent({
    task: await fixture(),
    llm,
    tmpRoot,
    maxConsecutiveToolErrors: 4,
  });
  expect(result).toMatchObject({
    stopReason: "tool_errors",
    rounds: 1,
    errorMessage: "Stopped after 4 consecutive tool errors",
  });
  expect(result.steps[0].toolResults).toHaveLength(4);
  expect(llm.complete).toHaveBeenCalledOnce();
});

test.each([4, 6])(
  "applies the default tool error limit after %i consecutive errors",
  async (count) => {
    const bad = Array.from({ length: count }, (_, index) =>
      tool(`bad-${index}`, "unknown"),
    );
    const llm = scriptedClient(completion(bad), completion([submit]));
    const result = await runAgent({ task: await fixture(), llm, tmpRoot });
    expect(result.config).toEqual({
      maxRounds: 12,
      maxConsecutiveToolErrors: 6,
      roundWarning: false,
      runTests: false,
      toolMode: "direct",
    });
    if (count === 4) {
      expect(result).toMatchObject({ stopReason: "submitted", rounds: 2 });
    } else {
      expect(result).toMatchObject({
        stopReason: "tool_errors",
        rounds: 1,
        errorMessage: "Stopped after 6 consecutive tool errors",
      });
    }
    expect(result.steps[0].toolResults).toHaveLength(count);
  },
);

const warning = "You have one round left. Make your edit and call submit.";

test.each([true, false])(
  "uses the penultimate-round warning when roundWarning is %s",
  async (roundWarning) => {
    const llm = scriptedClient(
      completion([tool("first", "list_files")]),
      completion([tool("second", "list_files")]),
      completion([tool("third", "list_files")]),
    );
    const result = await runAgent({
      task: await fixture(),
      llm,
      tmpRoot,
      maxRounds: 3,
      maxConsecutiveToolErrors: 8,
      roundWarning,
    });
    expect(result).toMatchObject({ stopReason: "round_limit", rounds: 3 });
    expect(result.config).toEqual({
      maxRounds: 3,
      maxConsecutiveToolErrors: 8,
      roundWarning,
      runTests: false,
      toolMode: "direct",
    });
    const warningMessage = { role: "user", content: warning };
    for (const request of llm.requests.slice(0, 2)) {
      expect(request.messages).not.toContainEqual(warningMessage);
    }
    const finalRequest = llm.requests[2].messages;
    if (roundWarning) {
      expect(finalRequest.slice(-2)).toEqual([
        { role: "tool", toolCallId: "second", content: "main.py\ntests/" },
        warningMessage,
      ]);
    } else {
      expect(finalRequest).not.toContainEqual(warningMessage);
    }
    const history = llm.complete.mock.calls[2][0].messages;
    expect(
      history.filter((message) => message.content === warning),
    ).toHaveLength(roundWarning ? 1 : 0);
  },
);

test("does not append a warning when round two submits", async () => {
  const llm = scriptedClient(
    completion([tool("first", "list_files")]),
    completion([submit]),
  );
  const result = await runAgent({
    task: await fixture(),
    llm,
    tmpRoot,
    maxRounds: 3,
    roundWarning: true,
  });
  expect(result).toMatchObject({ stopReason: "submitted", rounds: 2 });
  expect(llm.complete).toHaveBeenCalledTimes(2);
  expect(llm.complete.mock.calls[1][0].messages).not.toContainEqual({
    role: "user",
    content: warning,
  });
});

test("returns the partial patch and only counts completed rounds after an LLM failure", async () => {
  const llm = scriptedClient(
    completion([edit]),
    new Error("Unavailable sk-private12345"),
  );
  const result = await runAgent({ task: await fixture(), llm, tmpRoot });
  expect(result).toMatchObject({
    stopReason: "llm_error",
    rounds: 1,
    modelCalls: 1,
    errorMessage: "Unavailable [redacted]",
  });
  expect(result.patch).toContain("-value = 1\n+value = 2\n");
  expect(result.steps).toHaveLength(1);
});

test("rejects a missing issue and cleans up the session opened for it", async () => {
  const task = { ...(await fixture()), issuePath: join(tmpRoot, "missing.md") };
  const llm = scriptedClient();
  const openSession = vi.fn(startSession);
  await expect(
    runAgent({ task, llm, tmpRoot, startSession: openSession }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(openSession).toHaveBeenCalledWith(task, { tmpRoot });
  expect(llm.complete).not.toHaveBeenCalled();
});

test("reports cached responses separately from model calls", async () => {
  const llm = scriptedClient(
    completion([tool("list", "list_files")], true),
    completion([submit]),
  );
  const result = await runAgent({ task: await fixture(), llm, tmpRoot });
  expect(result).toMatchObject({
    rounds: 2,
    cachedCalls: 1,
    modelCalls: 1,
    tokensIn: 24,
    tokensOut: 6,
  });
});

test("skips edits after submit and records the skipped results in order", async () => {
  const llm = scriptedClient(completion([submit, edit]));
  const result = await runAgent({ task: await fixture(), llm, tmpRoot });
  expect(result).toMatchObject({ patch: "", stopReason: "submitted" });
  expect(result.steps[0].toolResults).toEqual([
    {
      toolCallId: "submit",
      name: "submit",
      content: "submitted",
      isError: false,
    },
    {
      toolCallId: "edit",
      name: "edit_file",
      content: "Not executed: already submitted.",
      isError: false,
    },
  ]);
});

test("truncates recorded tool results while preserving the model's tool message", async () => {
  const task = await fixture();
  const text = "x".repeat(700);
  await writeFile(join(task.repoDir, "long.txt"), text);
  const llm = scriptedClient(
    completion([tool("read", "read_file", { path: "long.txt" })]),
    completion([submit]),
  );
  const result = await runAgent({ task, llm, tmpRoot });
  const recorded = result.steps[0].toolResults[0].content;
  expect(recorded).toHaveLength(500);
  expect(recorded.endsWith("[...truncated]")).toBe(true);
  expect(llm.requests[1].messages.at(-1)).toEqual({
    role: "tool",
    toolCallId: "read",
    content: `Total lines: 1\n1: ${text}`,
  });
});

function pythonSandboxAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("docker", ["image", "inspect", "repo-fixer-python"], {
      stdio: "ignore",
      timeout: 10_000,
    });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

test.each([true, false])(
  "only invokes the suite callback when runTests is %s",
  async (runTests) => {
    const task = await fixture();
    const suite = vi.mocked(runWorkspaceSuite);
    suite.mockClear();
    if (runTests) suite.mockResolvedValueOnce("1 passed");
    const llm = scriptedClient(
      completion([tool("suite", "run_tests")]),
      completion([submit]),
    );
    const result = await runAgent({ task, llm, tmpRoot, runTests });
    expect(result.config.runTests).toBe(runTests);
    expect(
      llm.requests[0].tools
        ?.map((definition) => definition.name)
        .includes("run_tests"),
    ).toBe(runTests);
    expect(result.steps[0].toolResults[0]).toMatchObject(
      runTests
        ? { isError: false, content: "1 passed" }
        : { isError: true, content: "Unknown tool." },
    );
    if (runTests) {
      expect(suite).toHaveBeenCalledExactlyOnceWith(
        task,
        expect.stringContaining("repo-fixer-ws-"),
        { tmpRoot },
      );
    } else {
      expect(suite).not.toHaveBeenCalled();
    }
  },
);

test("keeps the default model request identical to direct toolbox definitions", async () => {
  const task = await fixture();
  const implicit = scriptedClient(completion([submit]));
  const explicit = scriptedClient(completion([submit]));
  await runAgent({ task, llm: implicit, tmpRoot });
  await runAgent({ task, llm: explicit, tmpRoot, toolMode: "direct" });
  expect(implicit.requests).toEqual(explicit.requests);
  expect(implicit.requests[0].tools).toEqual(
    createToolbox({
      workspaceDir: task.repoDir,
      protectedPaths: task.restorePaths,
    }).definitions,
  );
});

test("uses the local workspace suite with MCP file tools and cleans up the workspace", async () => {
  const task = await fixture();
  const suite = vi.mocked(runWorkspaceSuite);
  suite.mockClear();
  suite.mockResolvedValueOnce("1 passed");
  const llm = scriptedClient(
    completion([edit, tool("suite", "run_tests")]),
    completion([submit]),
  );
  const result = await runAgent({
    task,
    llm,
    tmpRoot,
    runTests: true,
    toolMode: "mcp",
  });
  expect(result.config).toMatchObject({ toolMode: "mcp", runTests: true });
  expect(result.stopReason).toBe("submitted");
  expect(result.patch).toContain("+value = 2");
  expect(result.steps[0].toolResults[1]).toMatchObject({
    content: "1 passed",
    isError: false,
  });
  expect(suite).toHaveBeenCalledExactlyOnceWith(
    task,
    expect.stringContaining("repo-fixer-ws-"),
    { tmpRoot },
  );
});

test("cleans up the workspace when MCP setup is followed by an issue read failure", async () => {
  const task = { ...(await fixture()), issuePath: join(tmpRoot, "missing.md") };
  const llm = scriptedClient();
  await expect(
    runAgent({ task, llm, tmpRoot, toolMode: "mcp" }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(llm.complete).not.toHaveBeenCalled();
});

test.each(["direct", "mcp"] as const)("appends retrieval after run_tests and executes it locally in %s mode", async (toolMode) => {
  const task = await fixture();
  const llm = scriptedClient(
    completion([tool("lookup", "retrieve_code", { query: "find value" })]),
    completion([submit]),
  );
  const search = vi.fn().mockResolvedValue([]);
  const close = vi.fn();
  const openRetrieval = vi.fn().mockResolvedValue({ search, close });
  const retrieval = { corpus: "benchmark", chunker: "ast" } as const;
  const result = await runAgent({ task, llm, tmpRoot, toolMode, runTests: true, retrieval, openRetrieval });
  expect(llm.requests[0].tools?.slice(-2).map(({ name }) => name)).toEqual(["run_tests", "retrieve_code"]);
  expect(openRetrieval).toHaveBeenCalledExactlyOnceWith({ ...retrieval, repo: task.id });
  expect(search).toHaveBeenCalledExactlyOnceWith("find value", 5);
  expect(result.config.retrieval).toEqual({ enabled: true, ...retrieval });
  expect(close).toHaveBeenCalledTimes(1);
});

test("stops on a missing retrieval index before the model is called", async () => {
  const task = await fixture();
  const llm = scriptedClient();
  const openRetrieval = vi.fn().mockRejectedValue(new Error(
    "Build the index with: npm run retrieval -- index --bench --chunker ast --corpus benchmark",
  ));
  await expect(runAgent({
    task, llm, tmpRoot, openRetrieval, retrieval: { corpus: "benchmark", chunker: "ast" },
  })).rejects.toThrow("npm run retrieval -- index");
  expect(llm.complete).not.toHaveBeenCalled();
});

test("closes the retrieval connection when run setup fails", async () => {
  const task = { ...(await fixture()), issuePath: join(tmpRoot, "missing.md") };
  const close = vi.fn();
  await expect(runAgent({
    task, llm: scriptedClient(), tmpRoot,
    openRetrieval: vi.fn().mockResolvedValue({ search: vi.fn(), close }),
    retrieval: { corpus: "benchmark", chunker: "ast" },
  })).rejects.toMatchObject({ code: "ENOENT" });
  expect(close).toHaveBeenCalledTimes(1);
});

test("run_tests sees the py-003 failure with original tests and pytest configuration", async ({
  skip,
}) => {
  if (!(await pythonSandboxAvailable())) {
    const reason =
      "Agent run_tests integration skipped: Docker or repo-fixer-python image unavailable.";
    process.stderr.write(`${reason}\n`);
    skip(reason);
  }
  const task = await loadTask(
    fileURLToPath(
      new URL("../../../bench/tasks/py-003-null-email/", import.meta.url),
    ),
  );
  const llm = scriptedClient(
    completion([tool("suite", "run_tests")]),
    completion([submit]),
  );
  const result = await runAgent({
    task,
    llm,
    tmpRoot,
    runTests: true,
    startSession: async (loaded, options) => {
      const session = await startSession(loaded, options);
      try {
        await Promise.all([
          writeFile(
            join(session.workspaceDir, "tests/test_cleaning.py"),
            "def test_replacement():\n    assert True\n",
          ),
          writeFile(
            join(session.workspaceDir, "pytest.ini"),
            `[pytest]\npythonpath = .\naddopts = --deselect ${task.targetTest}\n`,
          ),
        ]);
        return session;
      } catch (error) {
        await session.cleanup();
        throw error;
      }
    },
  });
  expect(result.stopReason).toBe("submitted");
  const suite = result.steps[0].toolResults[0];
  expect(suite.isError).toBe(false);
  const output = llm.requests[1].messages.at(-1)?.content;
  expect(output).toContain("1 failed, 9 passed");
  expect(output).toContain("test_null_email_is_blank");
});

test.for(["direct", "mcp"] as const)(
  "resolves real pagination with the patch from a scripted agent edit (%s)",
  { timeout: 120_000 },
  async (toolMode, { skip }) => {
    if (!(await pythonSandboxAvailable())) {
      const reason =
        "Agent pagination integration skipped: Docker or repo-fixer-python image unavailable.";
      process.stderr.write(`${reason}\n`);
      skip(reason);
    }
    const task = await loadTask(
      fileURLToPath(
        new URL("../../../bench/tasks/py-001-pagination/", import.meta.url),
      ),
    );
    const llm = scriptedClient(
      completion([
        tool("edit", "edit_file", {
          path: "src/pagination.py",
          old_string: "    return total_items // per_page",
          new_string: "    return (total_items + per_page - 1) // per_page",
        }),
      ]),
      completion([submit]),
    );
    const result = await runAgent({ task, llm, tmpRoot, toolMode });
    expect(result.stopReason).toBe("submitted");
    const verdict = await runTask(task, result.patch, { tmpRoot });
    expect(verdict, verdict.output).toMatchObject({
      resolved: true,
      patchTouchedTests: false,
    });
  },
);
