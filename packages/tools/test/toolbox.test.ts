import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "@repo-fixer/llm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createToolbox } from "../src/index.js";
import type { ToolboxLimits } from "../src/index.js";

let tmpRoot: string;
let workspaceDir: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "repo-fixer-toolbox-test-"));
  workspaceDir = join(tmpRoot, "workspace");
  await mkdir(workspaceDir);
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

function toolbox(limits?: Partial<ToolboxLimits>) {
  return createToolbox({
    workspaceDir,
    protectedPaths: ["tests", "pytest.ini"],
    limits,
  });
}

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: "call", name, arguments: args };
}

function edit(path: string, old_string: string, new_string: string) {
  return call("edit_file", { path, old_string, new_string });
}

async function file(path: string, contents: string | Buffer) {
  await writeFile(join(workspaceDir, path), contents);
}

test("describes all five tools with closed object schemas", () => {
  const { definitions } = toolbox();
  expect(definitions.map((definition) => definition.name)).toEqual([
    "list_files",
    "read_file",
    "search_text",
    "edit_file",
    "submit",
  ]);
  for (const definition of definitions) {
    expect(definition.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
  }
  expect(definitions[1].parameters.required).toEqual(["path"]);
});

test("only exposes run_tests when configured and accepts no arguments", async () => {
  expect(await toolbox().execute(call("run_tests"))).toEqual({
    isError: true,
    content: "Unknown tool.",
  });
  const runTests = vi.fn(async () => "1 passed");
  const tools = createToolbox({ workspaceDir, protectedPaths: [], runTests });
  expect(tools.definitions).toHaveLength(6);
  expect(tools.definitions.at(-1)).toEqual({
    name: "run_tests",
    description:
      "Run the project's test suite on your current changes and return the pytest output.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  });
  expect(await tools.execute(call("run_tests", { command: "pytest" }))).toEqual(
    {
      isError: true,
      content: "Invalid tool arguments.",
    },
  );
  expect(runTests).not.toHaveBeenCalled();
  expect(await tools.execute(call("run_tests"))).toEqual({
    isError: false,
    content: "1 passed",
  });
});

test.each([
  {
    name: "passing suite",
    before: "............ [100%]\n",
    counts: "12 passed",
  },
  {
    name: "failed assertion",
    before: [
      "F........... [100%]",
      "=================================== FAILURES ===================================",
      "_____________________________________ test_value _____________________________________",
      ">       assert actual == expected",
      "E       AssertionError: expected a result in 0.20s",
      "tests/test_value.py:5: AssertionError",
      "=========================== short test summary info ============================",
      "FAILED tests/test_value.py::test_value - AssertionError: expected a result in 0.20s",
      "",
    ].join("\n"),
    counts: "1 failed, 11 passed",
  },
  {
    name: "collection error",
    before: [
      "==================================== ERRORS ====================================",
      "___________________ ERROR collecting tests/test_value.py ____________________",
      "E   ModuleNotFoundError: No module named 'app'",
      "!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!",
      "",
    ].join("\n"),
    counts: "1 error",
  },
])("removes pytest summary timing for a $name", async ({ before, counts }) => {
  const runTests = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce(`${before}${counts} in 0.20s\n`)
    .mockResolvedValueOnce(`${before}${counts} in 1.34s (0:00:01)\n`);
  const tools = createToolbox({ workspaceDir, protectedPaths: [], runTests });
  const first = await tools.execute(call("run_tests"));
  expect(first).toEqual({ isError: false, content: `${before}${counts}\n` });
  expect(await tools.execute(call("run_tests"))).toEqual(first);
});

test("removes pytest elapsed time before capping the output tail", async () => {
  const summary = "===== 10 passed =====\n";
  const tools = createToolbox({
    workspaceDir,
    protectedPaths: [],
    limits: { maxOutputChars: summary.length },
    runTests: async () => "===== 10 passed in 0.20s (0:00:00) =====\n",
  });
  expect(await tools.execute(call("run_tests"))).toEqual({
    isError: false,
    content: summary,
  });
});

test("allows four suite calls and refuses the fifth", async () => {
  const runTests = vi.fn(async () => "1 passed");
  const tools = createToolbox({ workspaceDir, protectedPaths: [], runTests });
  for (let i = 0; i < 4; i++) {
    expect(await tools.execute(call("run_tests"))).toEqual({
      isError: false,
      content: "1 passed",
    });
  }
  expect(await tools.execute(call("run_tests"))).toEqual({
    isError: true,
    content: "run_tests limit reached.",
  });
  expect(runTests).toHaveBeenCalledTimes(4);
});

test("reports a fixed message when the suite callback throws", async () => {
  const tools = createToolbox({
    workspaceDir,
    protectedPaths: [],
    runTests: async () => {
      throw new Error(`Private diagnostic: ${workspaceDir}`);
    },
  });
  expect(await tools.execute(call("run_tests"))).toEqual({
    isError: true,
    content: "Could not run tests.",
  });
});

test("redacts host paths and keeps the tail of suite output", async () => {
  const tools = createToolbox({
    workspaceDir,
    protectedPaths: [],
    limits: { maxOutputChars: 48 },
    runTests: async () =>
      `${"initial output ".repeat(10)}\n${workspaceDir}\n1 failed, 9 passed`,
  });
  const result = await tools.execute(call("run_tests"));
  expect(result.isError).toBe(false);
  expect(result.content).toHaveLength(48);
  expect(result.content).toMatch(
    /^\[truncated\].*\[path redacted\]\n1 failed, 9 passed$/s,
  );
  expect(result.content).not.toContain(workspaceDir);
  expect(result.content).not.toContain("initial output");
});

test("lists sorted entries with directory markers and skips ignored directories", async () => {
  for (const dir of [
    "src",
    "a",
    "assets",
    "__pycache__",
    ".pytest_cache",
    ".git",
  ]) {
    await mkdir(join(workspaceDir, dir));
  }
  await file("z.py", "");
  await file("a.py", "");
  await file("src/main.py", "");
  const tools = toolbox();
  expect(await tools.execute(call("list_files"))).toEqual({
    content: "a/\na.py\nassets/\nsrc/\nz.py",
    isError: false,
  });
  expect(
    await tools.execute(call("list_files", { path: "src" })),
  ).toMatchObject({ content: "main.py" });
});

test("reads a numbered range with the total line count and a truncation marker", async () => {
  await file("main.py", "one\ntwo\nthree\nfour\n");
  const result = await toolbox({ maxReadLines: 2 }).execute(
    call("read_file", {
      path: "main.py",
      start_line: 2,
      end_line: 4,
    }),
  );
  expect(result).toEqual({
    content: "Total lines: 4\n2: two\n3: three\n[truncated]",
    isError: false,
  });
});

test.each([
  ["range", { start_line: 2, end_line: 1 }, "Invalid line range."],
  ["start", { start_line: 0 }, "Invalid tool arguments."],
  ["ending line", { end_line: 1.2 }, "Invalid tool arguments."],
])("rejects an invalid read %s", async (_, range, message) => {
  await file("main.py", "one\n");
  expect(
    await toolbox().execute(call("read_file", { ...range, path: "main.py" })),
  ).toEqual({
    content: message,
    isError: true,
  });
});

test("rejects oversized files and text with NUL bytes", async () => {
  await file("large.py", "12345");
  await file("binary", Buffer.from([65, 0, 66]));
  const tools = toolbox({ maxFileBytes: 4 });
  expect(await tools.execute(call("read_file", { path: "large.py" }))).toEqual({
    content: "File exceeds the size limit.",
    isError: true,
  });
  expect(await tools.execute(call("read_file", { path: "binary" }))).toEqual({
    content: "Binary files cannot be read.",
    isError: true,
  });
});

test("searches in path and line order, treats punctuation literally, and stops at the result cap", async () => {
  for (const dir of ["a", "__pycache__", ".pytest_cache", ".git"]) {
    await mkdir(join(workspaceDir, dir));
    await file(`${dir}/match.py`, "hit.* early\n");
  }
  await file("z.py", "hit.* late\n");
  await file("a.py", "hit ordinary\nhit.* first\nhit.* second\n");
  await file("binary", Buffer.from("hit.*\0"));
  const tools = toolbox({ maxSearchResults: 3 });
  expect(
    await tools.execute(call("search_text", { pattern: "hit.*" })),
  ).toEqual({
    content:
      "a.py:2: hit.* first\na.py:3: hit.* second\na/match.py:1: hit.* early\n[truncated]",
    isError: false,
  });
  expect(
    await tools.execute(call("search_text", { pattern: "hit.*", path: "a" })),
  ).toEqual({
    content: "a/match.py:1: hit.* early",
    isError: false,
  });
});

test("rejects an empty search pattern", async () => {
  expect(await toolbox().execute(call("search_text", { pattern: "" }))).toEqual(
    {
      content: "pattern must not be empty.",
      isError: true,
    },
  );
});

test.each(["/", "\\"])(
  "accepts one trailing %j on tool paths",
  async (separator) => {
    await mkdir(join(workspaceDir, "src"));
    await mkdir(join(workspaceDir, "tests"));
    await file("src/main.py", "x\n");
    const tools = toolbox();
    const path = `src${separator}`;

    expect(await tools.execute(call("list_files", { path }))).toEqual(
      await tools.execute(call("list_files", { path: "src" })),
    );
    expect(await tools.execute(call("read_file", { path }))).toEqual({
      content: "Expected a file.",
      isError: true,
    });
    expect(
      await tools.execute(call("search_text", { path, pattern: "x" })),
    ).toEqual({
      content: "src/main.py:1: x",
      isError: false,
    });
    expect(await tools.execute(edit(`tests${separator}`, "x", "y"))).toEqual({
      content: "Path is protected.",
      isError: true,
    });
    expect(
      await tools.execute(edit(`src/main.py${separator}`, "x", "y")),
    ).toEqual({
      content: "Edited src/main.py.",
      isError: false,
    });
  },
);

test("edits existing files and records each edited path once", async () => {
  await file("one.py", "old\n");
  await file("two.py", "old\n");
  const tools = toolbox();
  expect(await tools.execute(edit("one.py", "old", "new"))).toMatchObject({
    isError: false,
  });
  expect(await tools.execute(edit("./one.py", "new", "latest"))).toMatchObject({
    isError: false,
  });
  expect(await tools.execute(edit("two.py", "old", "other"))).toMatchObject({
    isError: false,
  });
  expect(await readFile(join(workspaceDir, "one.py"), "utf8")).toBe("latest\n");
  expect(tools.editedFiles()).toEqual(["one.py", "two.py"]);
});

test.each([
  [
    "missing file",
    "missing.py",
    "old",
    "new",
    "File or directory does not exist.",
  ],
  ["missing text", "main.py", "missing", "new", "old_string was not found."],
  [
    "multiple matches",
    "main.py",
    "old",
    "new",
    "old_string occurs 2 times. Include more surrounding lines to make it unique.",
  ],
  ["empty text", "main.py", "", "new", "old_string must not be empty."],
  [
    "unchanged",
    "main.py",
    "unique",
    "unique",
    "The edit would not change the file.",
  ],
])("rejects an edit with %s", async (_, path, old, replacement, message) => {
  await file("main.py", "old old unique\n");
  const tools = toolbox();
  expect(await tools.execute(edit(path, old, replacement))).toEqual({
    content: message,
    isError: true,
  });
  expect(await readFile(join(workspaceDir, "main.py"), "utf8")).toBe(
    "old old unique\n",
  );
  expect(tools.editedFiles()).toEqual([]);
});

test.each(["tests/x.py", "tests\\x.py", "pytest.ini"])(
  "protects %s from editing but allows reads",
  async (path) => {
    await mkdir(join(workspaceDir, "tests"));
    await file("tests/x.py", "old\n");
    await file("pytest.ini", "old\n");
    await file("tests-other.py", "old\n");
    const tools = toolbox();
    expect(await tools.execute(edit(path, "old", "new"))).toEqual({
      content: "Path is protected.",
      isError: true,
    });
    expect(await tools.execute(call("read_file", { path }))).toMatchObject({
      isError: false,
      content: "Total lines: 1\n1: old",
    });
    expect(
      await tools.execute(edit("tests-other.py", "old", "new")),
    ).toMatchObject({ isError: false });
  },
);

test.each([
  "TESTS/x.py",
  "Tests/x.py",
  "tests./x.py",
  "pytest.ini ",
  "pytest.ini.",
  "./tests/x.py",
  "tests//x.py",
  "tests/./x.py",
])("refuses edits through protected path alias %j", async (path) => {
  await mkdir(join(workspaceDir, "tests"));
  await file("tests/x.py", "old\n");
  await file("pytest.ini", "old\n");
  const tools = toolbox();

  const result = await tools.execute(edit(path, "old", "new"));
  expect(result.isError).toBe(true);
  expect([
    "Path is protected.",
    "Path must stay inside the workspace.",
  ]).toContain(result.content);
  expect(await readFile(join(workspaceDir, "tests/x.py"), "utf8")).toBe(
    "old\n",
  );
  expect(await readFile(join(workspaceDir, "pytest.ini"), "utf8")).toBe(
    "old\n",
  );
  expect(tools.editedFiles()).toEqual([]);
});

test("keeps CRLF for newly inserted lines and retains the final newline", async () => {
  await file("main.py", "before\r\nold\r\n");
  expect(
    await toolbox().execute(edit("main.py", "before\nold\n", "new\nadded")),
  ).toMatchObject({ isError: false });
  expect(await readFile(join(workspaceDir, "main.py"), "utf8")).toBe(
    "new\r\nadded\r\n",
  );
});

test("retains mixed endings outside the edit and leaves a file without a final newline", async () => {
  await file("main.py", "one\r\ntwo\nlast");
  expect(
    await toolbox().execute(edit("main.py", "last", "new\n")),
  ).toMatchObject({ isError: false });
  expect(await readFile(join(workspaceDir, "main.py"), "utf8")).toBe(
    "one\r\ntwo\nnew",
  );
});

test("submits a summary and defaults to an empty summary", async () => {
  const tools = toolbox();
  expect(
    await tools.execute(call("submit", { summary: "Changed pagination." })),
  ).toEqual({
    content: "submitted",
    isError: false,
    submitted: "Changed pagination.",
  });
  expect(await tools.execute(call("submit"))).toEqual({
    content: "submitted",
    isError: false,
    submitted: "",
  });
});

test.each([
  "..",
  "a/../b",
  "/outside",
  "C:\\x",
  "a\\..\\b",
  "a//b",
  "src//",
  "/",
  "\\\\",
  "",
  "a\0b",
])("refuses a path outside the path rules (%j)", async (path) => {
  const tools = toolbox();
  for (const request of [
    call("list_files", { path }),
    call("read_file", { path }),
    call("search_text", { path, pattern: "a" }),
    edit(path, "a", "b"),
  ]) {
    expect(await tools.execute(request)).toEqual({
      content: "Path must stay inside the workspace.",
      isError: true,
    });
  }
});

test("treats backslashes as separators in valid paths", async () => {
  await mkdir(join(workspaceDir, "src"));
  await file("src/main.py", "ok\n");
  expect(
    await toolbox().execute(call("read_file", { path: "src\\main.py" })),
  ).toEqual({
    content: "Total lines: 1\n1: ok",
    isError: false,
  });
});

test("hides Git metadata from listings and searches", async () => {
  await mkdir(join(workspaceDir, ".git"));
  await mkdir(join(workspaceDir, "nested", ".GiT"), { recursive: true });
  await file(".git/config", "needle in Git metadata\n");
  await file("nested/.GiT/config", "needle in nested Git metadata\n");
  await file(".gitignore", "*.pyc\n");
  await file("nested/public.txt", "needle in public file\n");
  const tools = toolbox();
  expect(await tools.execute(call("list_files"))).toEqual({
    content: ".gitignore\nnested/",
    isError: false,
  });
  expect(await tools.execute(call("list_files", { path: "nested" }))).toEqual({
    content: "public.txt",
    isError: false,
  });
  expect(
    await tools.execute(call("search_text", { pattern: "needle" })),
  ).toEqual({
    content: "nested/public.txt:1: needle in public file",
    isError: false,
  });
});

test.each([".git", ".GIT", "./.GiT"])(
  "refuses direct tool access to the Git directory %j",
  async (path) => {
    await mkdir(join(workspaceDir, ".git"));
    await file(".git/config", "old");
    const tools = toolbox();
    for (const request of [
      call("list_files", { path }),
      call("search_text", { path, pattern: "old" }),
      call("read_file", { path: `${path}/config` }),
      edit(`${path}/config`, "old", "new"),
    ]) {
      expect(await tools.execute(request)).toEqual({
        content: "Path is reserved.",
        isError: true,
      });
    }
    expect(await readFile(join(workspaceDir, ".git/config"), "utf8")).toBe(
      "old",
    );
  },
);

test("refuses read and edit when a nested segment is .git", async () => {
  await mkdir(join(workspaceDir, "nested", ".GiT"), { recursive: true });
  await file("nested/.GiT/config", "old");
  const tools = toolbox();
  const path = "nested/.GIT/config";
  for (const request of [
    call("read_file", { path }),
    edit(path, "old", "new"),
  ]) {
    expect(await tools.execute(request)).toEqual({
      content: "Path is reserved.",
      isError: true,
    });
  }
  expect(await readFile(join(workspaceDir, "nested/.GiT/config"), "utf8")).toBe(
    "old",
  );
});

test("refuses a symlink component and does not search through it", async ({
  skip,
}) => {
  const outside = join(tmpRoot, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.py"), "secret\n");
  try {
    await symlink(
      outside,
      join(workspaceDir, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error) {
    if (
      !["EACCES", "EPERM", "ENOSYS", "ENOTSUP"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
    const reason =
      "Symlink test skipped: this machine cannot create the symlink.";
    process.stderr.write(`${reason}\n`);
    skip(reason);
  }
  const tools = toolbox();
  expect(
    await tools.execute(call("read_file", { path: "alias/secret.py" })),
  ).toEqual({
    content: "Symlinks are not allowed.",
    isError: true,
  });
  expect(
    await tools.execute(call("search_text", { pattern: "secret" })),
  ).toEqual({ content: "", isError: false });
});

test.each([
  ["read_file", { path: 1 }],
  ["edit_file", { path: "x", old_string: "a" }],
  ["list_files", { path: "valid", extra: true }],
])("rejects invalid arguments for %s", async (name, args) => {
  expect(await toolbox().execute(call(name, args))).toEqual({
    content: "Invalid tool arguments.",
    isError: true,
  });
});

test("rejects an unknown tool", async () => {
  expect(await toolbox().execute(call("unknown"))).toEqual({
    content: "Unknown tool.",
    isError: true,
  });
});

test("includes the parse error without returning raw arguments", async () => {
  expect(
    await toolbox().execute({
      ...call("read_file"),
      parseError: "Expected an object",
      rawArguments: "private payload",
    }),
  ).toEqual({
    content: "Invalid tool arguments: Expected an object",
    isError: true,
  });
});

test("caps output and includes the truncation marker within the cap", async () => {
  await file("main.py", "long".repeat(30));
  const result = await toolbox({ maxOutputChars: 40 }).execute(
    call("read_file", { path: "main.py" }),
  );
  expect(result.content).toHaveLength(40);
  expect(result.content.endsWith("[truncated]")).toBe(true);
});

test("keeps code and path literals intact in read and search results", async () => {
  const lines = ["sum(x)/len(x)", "(a + b)//c", "(a + b)/2", '"/data/x"'];
  await file("main.py", lines.join("\n") + "\n");
  const tools = toolbox();
  expect(await tools.execute(call("read_file", { path: "main.py" }))).toEqual({
    content:
      "Total lines: 4\n" +
      lines.map((line, i) => `${i + 1}: ${line}`).join("\n"),
    isError: false,
  });
  for (const [i, line] of lines.entries()) {
    expect(await tools.execute(call("search_text", { pattern: line }))).toEqual(
      {
        content: `main.py:${i + 1}: ${line}`,
        isError: false,
      },
    );
  }
});

test("redacts known host roots from file results and absolute paths from errors and summaries", async () => {
  const roots = [
    workspaceDir,
    await realpath(workspaceDir),
    tmpdir(),
    await realpath(tmpdir()),
  ];
  const aliases = new Set(
    roots.flatMap((path) => [
      path.replaceAll("\\", "/"),
      path.replaceAll("/", "\\"),
    ]),
  );
  await file(
    "main.py",
    [
      ...Array.from(aliases, (path) => `marker ${path}`),
      "marker /private/host/file",
      "marker //server/share",
    ].join("\n"),
  );
  const tools = toolbox();
  for (const command of [
    call("read_file", { path: "main.py" }),
    call("search_text", { pattern: "marker" }),
  ]) {
    const result = await tools.execute(command);
    expect(result.content).toContain("[path redacted]");
    for (const path of aliases) expect(result.content).not.toContain(path);
    expect(result.content).toContain("marker /private/host/file");
    expect(result.content).toContain("marker //server/share");
  }
  const detail = `Unexpected text at ${workspaceDir}, /private/host/file and //server/share`;
  const error = await tools.execute({
    ...call("read_file"),
    parseError: detail,
  });
  expect(error).toEqual({
    content:
      "Invalid tool arguments: Unexpected text at [path redacted], [path redacted] and [path redacted]",
    isError: true,
  });
  expect(await tools.execute(call("submit", { summary: detail }))).toEqual({
    content: "submitted",
    isError: false,
    submitted:
      "Unexpected text at [path redacted], [path redacted] and [path redacted]",
  });
});
