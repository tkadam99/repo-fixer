import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

// Vitest loads the script source. Its own project type-checks it outside the harness rootDir.
const scriptPath = "../../../scripts/make-reference-patch.js";
const { makeReferencePatch } = (await import(scriptPath)) as {
  makeReferencePatch(options: {
    taskDir: string;
    fixedDir: string;
    tempRoot: string;
    allowMultiline: boolean;
  }): Promise<{ patch: string }>;
};

let fixture: string;
let taskDir: string;
let fixedDir: string;
let tempRoot: string;
let buggy: string;

beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "repo-fixer-patch-test-"));
  taskDir = join(fixture, "example");
  fixedDir = join(fixture, "fixed");
  tempRoot = join(fixture, "scratch");
  buggy = join(taskDir, "repo");
  await Promise.all([
    mkdir(join(buggy, "tests"), { recursive: true }),
    mkdir(join(fixedDir, "tests"), { recursive: true }),
    mkdir(tempRoot),
  ]);
  await Promise.all([
    writeFile(join(buggy, "value.py"), "first = 1\nsecond = 2\n"),
    writeFile(join(fixedDir, "value.py"), "first = 1\nsecond = 2\n"),
    writeFile(join(buggy, "tests", "test_value.py"), "assert True\n"),
    writeFile(join(fixedDir, "tests", "test_value.py"), "assert True\n"),
  ]);
});

afterEach(async () => {
  try {
    expect(await readdir(tempRoot)).toEqual([]);
  } finally {
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
});

function buildPatch(allowMultiline = false) {
  return makeReferencePatch({ taskDir, fixedDir, tempRoot, allowMultiline });
}

test("writes a one-line reference patch without changing the buggy repo", async () => {
  await writeFile(join(fixedDir, "value.py"), "first = 3\nsecond = 2\n");
  for (const name of [".git", "__pycache__", ".pytest_cache"]) {
    const directory = join(fixedDir, name);
    await mkdir(directory);
    await writeFile(join(directory, "ignored"), "do not copy\n");
  }
  const result = await buildPatch();
  expect(result).toMatchObject({
    counts: "1 changed file, 1 added, 1 removed",
    multiline: false,
    taskId: "example",
  });
  expect(result.patch).toContain("-first = 1\n+first = 3\n");
  expect(await readFile(join(taskDir, "reference.patch"), "utf8")).toBe(
    result.patch,
  );
  expect(await readdir(buggy)).toEqual(["tests", "value.py"]);
  expect(await readFile(join(buggy, "value.py"), "utf8")).toBe(
    "first = 1\nsecond = 2\n",
  );
});

test("rejects an empty diff and preserves the previous patch", async () => {
  const output = join(taskDir, "reference.patch");
  await writeFile(output, "previous patch");
  await expect(buildPatch()).rejects.toThrow("The patch is empty.");
  expect(await readFile(output, "utf8")).toBe("previous patch");
});

test("rejects a change under tests", async () => {
  await writeFile(join(fixedDir, "tests", "test_value.py"), "assert False\n");
  await expect(buildPatch()).rejects.toThrow(
    "Patch touches a protected path: tests/test_value.py",
  );
});

test("rejects a change to pytest.ini", async () => {
  await writeFile(join(buggy, "pytest.ini"), "[pytest]\npythonpath = .\n");
  await writeFile(join(fixedDir, "pytest.ini"), "[pytest]\npythonpath = src\n");
  await expect(buildPatch()).rejects.toThrow(
    "Patch touches a protected path: pytest.ini",
  );
});

test("rejects a two-line fix unless multiline patches are allowed", async () => {
  await writeFile(join(fixedDir, "value.py"), "first = 3\nsecond = 4\n");
  await expect(buildPatch()).rejects.toThrow(
    "Expected exactly one added and one removed line",
  );
  await expect(buildPatch(true)).resolves.toMatchObject({
    counts: "1 changed file, 2 added, 2 removed",
    multiline: true,
  });
});

test("rejects an added whitespace-only line", async () => {
  await writeFile(join(fixedDir, "value.py"), "   \nsecond = 2\n");
  await expect(buildPatch()).rejects.toThrow(
    "The patch adds or removes a whitespace-only line",
  );
});

test.each([
  [
    "insertion",
    "first = 1\nsecond = 2\nthird = 3\n",
    "1 changed file, 1 added, 0 removed",
  ],
  ["deletion", "first = 1\n", "1 changed file, 0 added, 1 removed"],
])(
  "accepts a pure %s only with --allow-multiline",
  async (_, fixed, counts) => {
    await writeFile(join(fixedDir, "value.py"), fixed);
    await expect(buildPatch()).rejects.toThrow(
      `(${counts}). Use --allow-multiline`,
    );
    await expect(buildPatch(true)).resolves.toMatchObject({
      counts,
      multiline: true,
    });
  },
);

test.each([
  ["spaces", "  "],
  ["a tab", "\t"],
])("rejects an added line ending with %s", async (_, trailing) => {
  await writeFile(
    join(fixedDir, "value.py"),
    `first = 3${trailing}\nsecond = 2\n`,
  );
  await expect(buildPatch()).rejects.toThrow(
    "The patch adds a line with trailing whitespace",
  );
});

test("reports a line-ending mismatch for a CRLF-only edit", async () => {
  await writeFile(join(fixedDir, "value.py"), "first = 1\r\nsecond = 2\r\n");
  await expect(buildPatch()).rejects.toThrow(
    new Error(
      "Line endings differ between the buggy and fixed file (value.py): buggy is LF, fixed is CRLF. Edit the fixed copy with LF line endings.",
    ),
  );
});

test("reports a CRLF-to-LF mismatch before whitespace or line counts", async () => {
  await writeFile(join(buggy, "value.py"), "first = 1\r\nsecond = 2\r\n");
  await writeFile(join(fixedDir, "value.py"), "\nsecond = 2 \n");
  await expect(buildPatch()).rejects.toThrow(
    new Error(
      "Line endings differ between the buggy and fixed file (value.py): buggy is CRLF, fixed is LF. Edit the fixed copy with LF line endings.",
    ),
  );
});

test("rejects a binary change", async () => {
  await writeFile(join(fixedDir, "value.py"), Buffer.from([65, 0, 66]));
  await expect(buildPatch()).rejects.toThrow(
    "Expected a text patch with line counts.",
  );
});

test("rejects a changed file that is absent from the buggy repo", async () => {
  await writeFile(join(fixedDir, "new.py"), "value = 1\n");
  await expect(buildPatch()).rejects.toThrow(
    "Changed file does not exist in the buggy repo: new.py",
  );
});
