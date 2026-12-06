import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { createRepositoryServer } from "../src/server.js";
import { createTestRunner, parseTestCommand } from "../src/test-command.js";

const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
let temporary: string;
let root: string;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "repo-fixer-mcp-test-"));
  root = join(await realpath(temporary), "workspace");
  await mkdir(join(root, "tests"), { recursive: true });
  await writeFile(join(root, "hello.py"), "def hello():\n    return 1\n");
  await writeFile(join(root, "tests", "protected.py"), "secret fixture\n");
});

afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((close) => close()));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

async function connect(
  options: Partial<Parameters<typeof createRepositoryServer>[0]> = {},
) {
  const server = createRepositoryServer({
    root,
    allowEdits: false,
    protectedPaths: [],
    ...options,
  });
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  cleanups.push(
    () => server.close(),
    () => client.close(),
  );
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = CallToolResultSchema.parse(
    await client.callTool({ name, arguments: args }),
  );
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("Expected a text result.");
  return { text: first.text, isError: result.isError };
}

test("lists only enabled tools and rejects unregistered names without echoing them", async () => {
  const client = await connect();
  expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
    "list_files",
    "read_file",
    "search_text",
    "search_symbols",
  ]);
  for (const name of ["edit_file", "run_tests", "/private/unknown"]) {
    expect(await call(client, name)).toEqual({
      text: "Unknown tool.",
      isError: true,
    });
  }
  const enabled = await connect({
    allowEdits: true,
    runTests: async () => ({ text: "ok", isError: false }),
  });
  const { tools } = await enabled.listTools();
  expect(tools.map(({ name }) => name)).toEqual([
    "list_files",
    "read_file",
    "search_text",
    "search_symbols",
    "edit_file",
    "run_tests",
  ]);
  expect(
    tools.find(({ name }) => name === "run_tests")?.inputSchema,
  ).toMatchObject({
    type: "object",
    properties: {},
    additionalProperties: false,
  });
});

test("advertises closed object schemas without a schema dialect key", async () => {
  const client = await connect({
    allowEdits: true,
    runTests: async () => ({ text: "ok", isError: false }),
  });
  const { tools } = await client.listTools();
  expect(tools).toHaveLength(6);
  for (const { inputSchema } of tools) {
    expect(inputSchema).not.toHaveProperty("$schema");
    expect(inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
  }
});

test("lists, reads, searches literally, and edits via the toolbox", async () => {
  const client = await connect({ allowEdits: true });
  expect(await call(client, "list_files")).toEqual({
    text: "hello.py\ntests/",
    isError: false,
  });
  expect(
    await call(client, "read_file", {
      path: "hello.py",
      start_line: 2,
      end_line: 2,
    }),
  ).toEqual({ text: "Total lines: 2\n2:     return 1", isError: false });
  expect(await call(client, "search_text", { pattern: "():" })).toEqual({
    text: "hello.py:1: def hello():",
    isError: false,
  });
  expect(
    await call(client, "edit_file", {
      path: "hello.py",
      old_string: "return 1",
      new_string: "return 2",
    }),
  ).toEqual({ text: "Edited hello.py.", isError: false });
  expect(await readFile(join(root, "hello.py"), "utf8")).toContain("return 2");
});

test("refuses malformed inputs, wrong path types, escape attempts and protected edits", async () => {
  const client = await connect({ allowEdits: true, protectedPaths: ["tests"] });
  const cases = [
    ["list_files", { path: "hello.py" }, "Expected a directory."],
    ["read_file", { path: "tests" }, "Expected a file."],
    ["search_text", { pattern: "" }, "pattern must not be empty."],
    ["list_files", { path: "../" }, "Path must stay inside the workspace."],
    [
      "read_file",
      { path: join(temporary, "outside.py") },
      "Path must stay inside the workspace.",
    ],
    [
      "search_symbols",
      { path: "..", name: "hello" },
      "Path must stay inside the workspace.",
    ],
    [
      "edit_file",
      {
        path: "tests/protected.py",
        old_string: "secret",
        new_string: "changed",
      },
      "Path is protected.",
    ],
    [
      "read_file",
      { path: "hello.py", "/private/host": true },
      "Invalid tool arguments.",
    ],
  ] as const;
  for (const [name, args, text] of cases) {
    expect(await call(client, name, args)).toEqual({ text, isError: true });
  }
  expect(await readFile(join(root, "tests", "protected.py"), "utf8")).toBe(
    "secret fixture\n",
  );
});

test("refuses symlinks to outside the workspace", async () => {
  await writeFile(join(temporary, "outside.py"), "def outside(): pass\n");
  await symlink(temporary, join(root, "link"), "junction");
  const client = await connect({ allowEdits: true });
  for (const [name, args] of [
    ["list_files", { path: "link" }],
    ["read_file", { path: "link/outside.py" }],
    ["search_text", { path: "link", pattern: "outside" }],
    ["search_symbols", { path: "link", name: "outside" }],
    [
      "edit_file",
      {
        path: "link/outside.py",
        old_string: "pass",
        new_string: "raise Exception()",
      },
    ],
  ] as const) {
    expect(await call(client, name, args)).toEqual({
      text: "Symlinks are not allowed.",
      isError: true,
    });
  }
  expect(await call(client, "search_symbols", { name: "outside" })).toEqual({
    text: "",
    isError: false,
  });
});

test("finds case-sensitive Python and TypeScript definitions and skips ignored files", async () => {
  await writeFile(
    join(root, "example.ts"),
    [
      "export default class Hello {}",
      "export async function helloAsync() {}",
      "export const helloArrow = () => 1;",
      "const other = helloArrow();",
    ].join("\n"),
  );
  for (const dir of [".git", "node_modules", "__pycache__"]) {
    await mkdir(join(root, dir));
    await writeFile(
      join(root, dir, "ignored.py"),
      "def helloIgnored(): pass\n",
    );
  }
  await writeFile(join(root, "binary.py"), "def helloBinary(): pass\n\0");
  await writeFile(
    join(root, "large.py"),
    "def helloLarge(): pass\n" + "x".repeat(200_000),
  );
  const client = await connect();
  expect(
    (await call(client, "search_symbols", { name: "hello", prefix: true }))
      .text,
  ).toBe(
    [
      "example.ts:2: function helloAsync",
      "example.ts:3: function helloArrow",
      "hello.py:1: function hello",
    ].join("\n"),
  );
  expect((await call(client, "search_symbols", { name: "hello" })).text).toBe(
    "hello.py:1: function hello",
  );
  expect(
    (
      await call(client, "search_symbols", {
        name: "Hello",
        path: "example.ts",
      })
    ).text,
  ).toBe("example.ts:1: class Hello");
  expect(
    (
      await call(client, "search_symbols", {
        name: "hello",
        path: "node_modules",
        prefix: true,
      })
    ).text,
  ).toBe("");
  expect(await call(client, "search_symbols", { name: "" })).toEqual({
    text: "name must not be empty.",
    isError: true,
  });
});

test("caps symbol results at 40 and marks truncation", async () => {
  await writeFile(
    join(root, "many.py"),
    Array.from({ length: 41 }, (_, i) => "def found_" + i + "(): pass\n").join(
      "",
    ),
  );
  const client = await connect();
  const response = await call(client, "search_symbols", {
    name: "found_",
    prefix: true,
  });
  expect(response.text.split("\n")).toHaveLength(41);
  expect(response.text.endsWith("[truncated]")).toBe(true);
  expect(response.text).not.toContain("found_40");
});

test("splits only trusted startup arguments and does not expand shell syntax", () => {
  expect(
    parseTestCommand('"C:\\Path To\\node.exe" "a b.js" \'\' && echo $HOME'),
  ).toEqual(["C:\\Path To\\node.exe", "a b.js", "", "&&", "echo", "$HOME"]);
  expect(() => parseTestCommand('node "unclosed')).toThrow(
    "Invalid test command.",
  );
  expect(() => parseTestCommand(" \t ")).toThrow("Invalid test command.");
});

test("runs the fixed command in the workspace and returns only the redacted output tail", async () => {
  await writeFile(
    join(root, "output.cjs"),
    'process.stdout.write("discard" + "x".repeat(8200) + "\\n\\x1b[31m" + process.cwd() + "\\x1b[0m");',
  );
  const client = await connect({
    runTests: createTestRunner(root, [process.execPath, "output.cjs"]),
  });
  expect(await call(client, "run_tests", { command: "ignored" })).toEqual({
    text: "Invalid tool arguments.",
    isError: true,
  });
  const { text, isError } = await call(client, "run_tests");
  expect(isError).toBe(false);
  expect(text).toHaveLength(8000);
  expect(text).toMatch(/^x+\n\[path redacted\]$/);
});

test("returns failing command output and a fixed error when the command cannot start", async () => {
  const failed = await connect({
    runTests: createTestRunner(root, [
      process.execPath,
      "-e",
      "process.stderr.write('FAILED'); process.exitCode = 1",
    ]),
  });
  expect(await call(failed, "run_tests")).toEqual({
    text: "FAILED",
    isError: true,
  });
  const missing = await connect({
    runTests: createTestRunner(root, [join(root, "missing-program")]),
  });
  expect(await call(missing, "run_tests")).toEqual({
    text: "Could not run the test command.",
    isError: true,
  });
});

test("kills a timed-out test process before it can finish", async () => {
  await writeFile(
    join(root, "slow.cjs"),
    [
      'const { writeFileSync } = require("node:fs");',
      'writeFileSync("started", "yes");',
      'setTimeout(() => writeFileSync("finished", "yes"), 3_000);',
    ].join("\n"),
  );
  const client = await connect({
    runTests: createTestRunner(root, [process.execPath, "slow.cjs"], 1_500),
  });
  expect(await call(client, "run_tests")).toEqual({
    text: "Test command timed out.",
    isError: true,
  });
  expect(await readFile(join(root, "started"), "utf8")).toBe("yes");
  await delay(3_000);
  await expect(readFile(join(root, "finished"), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 10_000);

describe("compiled CLI", () => {
  beforeAll(async () => {
    try {
      await access(bin);
    } catch {
      throw new Error("Run npm run build before testing the MCP server.");
    }
  });

  test("reports the package version in the initialize handshake", async () => {
    const { version } = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const client = new Client({ name: "stdio-version-test", version: "0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "--root", root],
    });
    cleanups.push(() => client.close());
    await client.connect(transport);
    expect(client.getServerVersion()?.version).toBe(version);
  }, 15_000);

  test("uses the stdio protocol without leaking startup or child output", async () => {
    await writeFile(
      join(root, "say hello.cjs"),
      'process.stdout.write("child stdout");',
    );
    const command = '"' + process.execPath + '" "say hello.cjs"';
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        bin,
        "--root",
        root,
        "--allow-edits",
        "--protect",
        "tests",
        "--protect",
        "hello.py",
        "--test-command",
        command,
      ],
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "0" });
    const protocolErrors: Error[] = [];
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    client.onerror = (error) => protocolErrors.push(error);
    cleanups.push(() => client.close());
    await client.connect(transport);
    expect((await client.listTools()).tools).toHaveLength(6);
    for (const path of ["tests/protected.py", "hello.py"])
      expect(
        await call(client, "edit_file", {
          path,
          old_string: "old",
          new_string: "new",
        }),
      ).toEqual({ text: "Path is protected.", isError: true });
    expect(await call(client, "run_tests")).toEqual({
      text: "child stdout",
      isError: false,
    });
    await client.close();
    expect(protocolErrors).toEqual([]);
    expect(stderr).toBe("");
  }, 15_000);

  test("prints CLI usage errors to stderr and exits 2", () => {
    for (const args of [
      [],
      ["--root", join(root, "hello.py")],
      ["--root", join(root, "missing")],
      ["--root", root, "--test-command", ""],
    ]) {
      const result = spawnSync(process.execPath, [bin, ...args], {
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: repo-fixer-mcp");
      expect(result.stderr).not.toContain(root);
    }
  }, 135_000);

  const environment = {
    ...getDefaultEnvironment(),
    REPO_FIXER_MCP_TEST_ONE: "visible one",
    REPO_FIXER_MCP_TEST_TWO: "visible two",
    LLM_API_KEY: "fake-api-key",
    DATABASE_URL: "fake-database-url",
  };
  const extraNames = [
    "REPO_FIXER_MCP_TEST_ONE",
    "REPO_FIXER_MCP_TEST_TWO",
  ] as const;

  test.each([false, true])(
    "forwards extra variables only on request (%s)",
    async (passExtras) => {
      const keys = [...extraNames, "LLM_API_KEY", "DATABASE_URL"];
      await writeFile(
        join(root, "env.cjs"),
        [
          "const keys = " + JSON.stringify(keys) + ";",
          "process.stdout.write(JSON.stringify(keys.map(key => process.env[key] ?? null)));",
        ].join("\n"),
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          bin,
          "--root",
          root,
          "--test-command",
          '"' + process.execPath + '" env.cjs',
          ...(passExtras
            ? extraNames.flatMap((name) => ["--pass-env", name])
            : []),
        ],
        env: environment,
        stderr: "pipe",
      });
      const client = new Client({ name: "stdio-test", version: "0" });
      cleanups.push(() => client.close());
      await client.connect(transport);
      const response = await call(client, "run_tests");
      expect(response.isError).toBe(false);
      expect(JSON.parse(response.text)).toEqual(
        passExtras
          ? ["visible one", "visible two", null, null]
          : [null, null, null, null],
      );
    },
    15_000,
  );

  test.each(["LLM_API_KEY", "DATABASE_URL", "llm_api_key", "database_url"])(
    "rejects forwarding %s as a usage error",
    (name) => {
      const result = spawnSync(
        process.execPath,
        [
          bin,
          "--root",
          root,
          "--test-command",
          '"' + process.execPath + '" --version',
          "--pass-env",
          name,
        ],
        { encoding: "utf8", timeout: 30_000, env: environment },
      );
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: repo-fixer-mcp");
      expect(result.stderr).not.toMatch(/fake-api-key|fake-database-url/);
    },
    45_000,
  );
});
