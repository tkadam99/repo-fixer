import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolbox } from "@repo-fixer/tools";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMcpToolbox } from "../src/mcp-tools.js";
import { withRetrievalTool } from "../src/retrieval-tool.js";

vi.setConfig({ testTimeout: 30_000 });

const serverUrl = new URL("../../mcp-server/dist/bin.js", import.meta.url);
const names = ["list_files", "read_file", "search_text", "edit_file", "submit"];
const original = "value = 1\n";
let temporary: string;
let workspaceDir: string;
let active: Awaited<ReturnType<typeof createMcpToolbox>> | undefined;

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "repo-fixer-agent-mcp-"));
  workspaceDir = join(temporary, "workspace");
  await mkdir(join(workspaceDir, "tests"), { recursive: true });
  await Promise.all([
    writeFile(join(workspaceDir, "main.py"), original),
    writeFile(join(workspaceDir, "tests", "test_main.py"), "assert True\n"),
    writeFile(join(workspaceDir, "pytest.ini"), "[pytest]\n"),
  ]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    await active?.close();
  } finally {
    active = undefined;
    await rm(temporary, { recursive: true, force: true });
  }
});

function options() {
  return { workspaceDir, protectedPaths: ["tests", "pytest.ini"] };
}

function call(name: string, args: Record<string, unknown> = {}) {
  return { id: name, name, arguments: args };
}

test.each([false, true])(
  "keeps the direct tool order, with local tests enabled: %s",
  async (enableTests) => {
    const runTests = vi.fn(async () => "local suite output");
    active = await createMcpToolbox({
      ...options(),
      extraTools: enableTests ? runTests : undefined,
    });
    const direct = createToolbox({
      ...options(),
      runTests: enableTests ? runTests : undefined,
    });
    expect(active.definitions.map(({ name }) => name)).toEqual(
      enableTests ? [...names, "run_tests"] : names,
    );
    expect(active.definitions.slice(4)).toEqual(direct.definitions.slice(4));
    expect(
      await active.execute(call("search_symbols", { name: "value" })),
    ).toEqual({
      content: "Unknown tool.",
      isError: true,
    });
    expect(await active.execute(call("run_tests"))).toEqual(
      enableTests
        ? { content: "local suite output", isError: false }
        : { content: "Unknown tool.", isError: true },
    );
    expect(runTests).toHaveBeenCalledTimes(enableTests ? 1 : 0);
  },
);

test("matches direct tool results for reads, searches, edits, refusals and submit", async () => {
  active = await createMcpToolbox(options());
  const direct = createToolbox(options());
  for (const request of [
    call("list_files"),
    call("read_file", { path: "main.py" }),
    call("search_text", { pattern: "= 1" }),
    call("read_file", { path: "../outside.py" }),
    call("edit_file", {
      path: "tests/test_main.py",
      old_string: "True",
      new_string: "False",
    }),
    call("edit_file", {
      path: "pytest.ini",
      old_string: "pytest",
      new_string: "other",
    }),
    call("submit", { summary: "/private/host/workspace/file" }),
    {
      ...call("read_file"),
      parseError: "Invalid JSON: raw input /private/host",
      rawArguments: "raw input",
    },
  ]) {
    expect(await active.execute(request)).toEqual(
      await direct.execute(request),
    );
  }
  expect(active.editedFiles()).toEqual([]);
  const edit = call("edit_file", {
    path: "./main.py",
    old_string: "1",
    new_string: "2",
  });
  const expected = await direct.execute(edit);
  await writeFile(join(workspaceDir, "main.py"), original);
  expect(await active.execute(edit)).toEqual(expected);
  expect(await readFile(join(workspaceDir, "main.py"), "utf8")).toBe(
    "value = 2\n",
  );
  expect(active.editedFiles()).toEqual(direct.editedFiles());
});

async function instrumentedServer(body = "") {
  const report = join(temporary, "server.json");
  const script = join(temporary, "record-server.mjs");
  const keys = [
    "LANG",
    "LLM_API_KEY",
    "DATABASE_URL",
    "REPO_FIXER_MCP_TEST_EXTRA",
    "USER",
    "USERNAME",
  ];
  await writeFile(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      "const keys = " + JSON.stringify(keys) + ";",
      "writeFileSync(" +
        JSON.stringify(report) +
        ", JSON.stringify({ pid: process.pid, env: keys.map(key => process.env[key] ?? null) }));",
      body,
      "await import(" + JSON.stringify(serverUrl.href) + ");",
    ].join("\n"),
  );
  return { command: [process.execPath, script] as const, report };
}

test("forwards only allowlisted environment values and closes the child process", async () => {
  vi.stubEnv("LANG", "mcp-test-locale");
  vi.stubEnv("LLM_API_KEY", "fake-key");
  vi.stubEnv("DATABASE_URL", "fake-database");
  vi.stubEnv("REPO_FIXER_MCP_TEST_EXTRA", "fake-extra");
  vi.stubEnv("USER", "fake-user");
  vi.stubEnv("USERNAME", "fake-username");
  const { command, report } = await instrumentedServer();
  active = await createMcpToolbox({ ...options(), serverCommand: command });
  const { pid, env } = JSON.parse(await readFile(report, "utf8")) as {
    pid: number;
    env: Array<string | null>;
  };
  expect(env).toEqual([
    "mcp-test-locale",
    null,
    null,
    null,
    null,
    process.platform === "win32" ? "" : null,
  ]);
  const search = vi.fn().mockResolvedValue([]);
  const withRetrieval = withRetrievalTool(active, { search, close: vi.fn() });
  expect(withRetrieval.definitions.at(-1)?.name).toBe("retrieve_code");
  expect(await withRetrieval.execute(call("retrieve_code", { query: "find value" })))
    .toEqual({ content: "No matching code chunks.", isError: false });
  expect(search).toHaveBeenCalledExactlyOnceWith("find value", 5);
  expect(() => process.kill(pid, 0)).not.toThrow();
  await active.close();
  await active.close();
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
});

test("closes a child that omits a required repository tool during setup", async () => {
  const { command, report } = await instrumentedServer(
    'process.argv.splice(process.argv.indexOf("--allow-edits"), 1);',
  );
  await expect(
    createMcpToolbox({ ...options(), serverCommand: command }),
  ).rejects.toThrow("Could not start the MCP toolbox.");
  const { pid } = JSON.parse(await readFile(report, "utf8")) as { pid: number };
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
});
