import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { loadTask } from "../src/index.js";

const spec = {
  id: "fixture-task",
  language: "python",
  category: "off-by-one",
  difficulty: "easy",
  split: "dev",
  testCommand: ["pytest", "-q"],
  targetTest: "tests/test_example.py::test_example",
  restorePaths: ["tests", "tests/unit"],
};

describe("loadTask", () => {
  let temporary: string;
  let directory: string;

  function writeSpec(value: Record<string, unknown>) {
    return writeFile(join(directory, "task.json"), JSON.stringify(value));
  }

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), "repo-fixer-task-"));
    directory = join(temporary, spec.id);
    await mkdir(join(directory, "repo", "tests", "unit"), { recursive: true });
    await Promise.all([
      writeSpec(spec),
      writeFile(join(directory, "issue.md"), "Example issue\n"),
    ]);
  });

  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true });
  });

  test("returns the task fields and absolute paths with an optional patch", async () => {
    await expect(loadTask(relative(process.cwd(), directory))).resolves.toEqual(
      {
        ...spec,
        repoDir: join(directory, "repo"),
        issuePath: join(directory, "issue.md"),
        referencePatchPath: join(directory, "reference.patch"),
      },
    );
  });

  test("rejects a missing task.json", async () => {
    await rm(join(directory, "task.json"));
    await expect(loadTask(directory)).rejects.toThrow(
      "task.json: file is missing",
    );
  });

  test("preserves the native JSON parse error", async () => {
    const invalidJson = "{";
    await writeFile(join(directory, "task.json"), invalidJson);
    await expect(loadTask(directory)).rejects.toThrow(SyntaxError);
  });

  test.each([{ value: null }, { value: [] }, { value: 5 }])(
    "rejects non-object JSON $value",
    async ({ value }) => {
      await writeFile(join(directory, "task.json"), JSON.stringify(value));
      await expect(loadTask(directory)).rejects.toThrow(
        new Error("task.json: must be an object"),
      );
    },
  );

  test("rejects a missing field", async () => {
    await writeSpec({ ...spec, targetTest: undefined });
    await expect(loadTask(directory)).rejects.toThrow(
      'task.json: "targetTest" must be a string',
    );
  });

  test("rejects a wrong field type", async () => {
    await writeSpec({ ...spec, category: 1 });
    await expect(loadTask(directory)).rejects.toThrow(
      'task.json: "category" must be a string',
    );
  });

  test.each(["language", "category", "targetTest"])(
    "rejects an empty %s",
    async (field) => {
      await writeSpec({ ...spec, [field]: "" });
      await expect(loadTask(directory)).rejects.toThrow(
        new Error(`task.json: "${field}" must be a string`),
      );
    },
  );

  test("rejects a whitespace-only field", async () => {
    await writeSpec({ ...spec, category: " \t" });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error('task.json: "category" must be a string'),
    );
  });

  test("rejects a bad language", async () => {
    await writeSpec({ ...spec, language: "typescript" });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error('task.json: "language" must be python or javascript'),
    );
  });

  test("rejects a bad difficulty", async () => {
    await writeSpec({ ...spec, difficulty: "expert" });
    await expect(loadTask(directory)).rejects.toThrow(
      'task.json: "difficulty" must be easy, medium, or hard',
    );
  });

  test("rejects a bad split", async () => {
    await writeSpec({ ...spec, split: "train" });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error('task.json: "split" must be dev or heldout'),
    );
  });

  test("rejects an empty test command", async () => {
    await writeSpec({ ...spec, testCommand: [] });
    await expect(loadTask(directory)).rejects.toThrow(
      'task.json: "testCommand" must be a non-empty array of strings',
    );
  });

  test.each([0, "", " \t"])(
    "rejects invalid test command entry %j",
    async (entry) => {
      await writeSpec({ ...spec, testCommand: ["pytest", entry] });
      await expect(loadTask(directory)).rejects.toThrow(
        new Error(
          'task.json: "testCommand" must be a non-empty array of strings',
        ),
      );
    },
  );

  test("rejects a restorePaths value that is not an array", async () => {
    await writeSpec({ ...spec, restorePaths: "tests" });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error('task.json: "restorePaths" must be an array of strings'),
    );
  });

  test("rejects an empty restorePaths array", async () => {
    await writeSpec({ ...spec, restorePaths: [] });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error('task.json: "restorePaths" must contain at least one entry'),
    );
  });

  test.each(["", "."])("rejects repo root restore path %j", async (entry) => {
    await writeSpec({ ...spec, restorePaths: [entry] });
    await expect(loadTask(directory)).rejects.toThrow(
      /^task\.json: "restorePaths"/,
    );
  });

  test.each(["../outside", "tests/../tests", "tests\\..\\outside"])(
    "rejects parent segments in restore path %j",
    async (entry) => {
      await writeSpec({ ...spec, restorePaths: [entry] });
      await expect(loadTask(directory)).rejects.toThrow(
        /^task\.json: "restorePaths"/,
      );
    },
  );

  test.each(["/tests", "C:\\tests"])(
    "rejects absolute restore path %j",
    async (entry) => {
      await writeSpec({ ...spec, restorePaths: [entry] });
      await expect(loadTask(directory)).rejects.toThrow(
        /^task\.json: "restorePaths"/,
      );
    },
  );

  test("rejects a restore path that does not exist", async () => {
    await writeSpec({ ...spec, restorePaths: ["tests", "missing-tests"] });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error(
        'task.json: "restorePaths" entry "missing-tests" does not exist in repo/',
      ),
    );
  });

  test("rejects a task ID that differs from the folder name", async () => {
    await writeSpec({ ...spec, id: "another-task" });
    await expect(loadTask(directory)).rejects.toThrow(
      'task.json: "id" must match the task folder name',
    );
  });

  test("reports a missing repo directory before checking restore paths", async () => {
    await rm(join(directory, "repo"), { recursive: true });
    await expect(loadTask(directory)).rejects.toThrow(
      new Error("repo/: expected a directory"),
    );
  });

  test("rejects a missing issue file", async () => {
    await rm(join(directory, "issue.md"));
    await expect(loadTask(directory)).rejects.toThrow(
      "issue.md: expected a file",
    );
  });
});

test("loads the real Python pagination task", async () => {
  const directory = fileURLToPath(
    new URL("../../../bench/tasks/py-001-pagination/", import.meta.url),
  );
  await expect(loadTask(directory)).resolves.toMatchObject({
    id: "py-001-pagination",
    language: "python",
    repoDir: join(directory, "repo"),
  });
});

test("loads every benchmark task directory", async () => {
  const root = fileURLToPath(new URL("../../../bench/tasks/", import.meta.url));
  const entries = await readdir(root, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory());
  expect(directories.length).toBeGreaterThanOrEqual(4);
  await Promise.all(
    directories.map(({ name }) =>
      expect(loadTask(join(root, name))).resolves.toMatchObject({ id: name }),
    ),
  );
});
