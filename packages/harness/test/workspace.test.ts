import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { loadTask, prepareWorkspace } from "../src/index.js";
import type { LoadedTask, PrepareOptions } from "../src/index.js";

async function snapshot(directory: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function visit(root: string, prefix = "") {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await visit(path, `${relative}/`);
      else
        files.set(
          relative,
          entry.isSymbolicLink()
            ? await readlink(path, "buffer")
            : await readFile(path),
        );
    }
  }
  await visit(directory);
  return files;
}

function editFile(path: string, before: string, after: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;
}

function addFile(path: string) {
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+added\n`;
}

const originals = new Map<string, Map<string, Buffer>>();
let temporary: string;
let tmpRoot: string;
let task: LoadedTask;

async function prepare(
  patch: string,
  options: PrepareOptions = {},
  fixture = task,
) {
  originals.set(fixture.repoDir, await snapshot(fixture.repoDir));
  return prepareWorkspace(fixture, patch, { tmpRoot, ...options });
}

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "repo-fixer-workspace-test-"));
  tmpRoot = join(temporary, "workspaces");
  const repoDir = join(temporary, "repo");
  task = {
    id: "test-task",
    language: "python",
    category: "off-by-one",
    difficulty: "easy",
    split: "dev",
    testCommand: ["pytest", "-q"],
    targetTest: "tests/check.txt",
    restorePaths: ["tests"],
    repoDir,
    issuePath: join(temporary, "issue.md"),
    referencePatchPath: join(temporary, "reference.patch"),
  };
  await Promise.all([
    mkdir(tmpRoot),
    mkdir(join(repoDir, "src"), { recursive: true }),
    mkdir(join(repoDir, "tests", "unit"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(repoDir, "src", "module.txt"), "before\n"),
    writeFile(join(repoDir, "tests", "check.txt"), "check\n"),
    writeFile(join(repoDir, "tests", "unit", "check.txt"), "unit\n"),
  ]);
});

afterEach(async () => {
  try {
    expect(originals.size).toBeGreaterThan(0);
    for (const [directory, before] of originals) {
      expect(await snapshot(directory)).toEqual(before);
    }
  } finally {
    originals.clear();
    await rm(temporary, { recursive: true, force: true });
  }
});

test.each(["", " \t\n"])(
  "accepts an empty patch %j without a patch file",
  async (patch) => {
    const workspace = await prepare(patch);

    expect(workspace).toMatchObject({
      applied: true,
      touchedPaths: [],
      touchedRestoredPaths: [],
    });
    expect(await snapshot(workspace.workspaceDir)).toEqual(
      originals.get(task.repoDir),
    );
    expect(await readdir(workspace.rootDir)).toEqual(["workspace"]);
  },
);

test("applies the real pagination reference patch to a copy", async () => {
  const fixture = await loadTask(
    fileURLToPath(
      new URL("../../../bench/tasks/py-001-pagination/", import.meta.url),
    ),
  );
  const patch = await readFile(fixture.referencePatchPath, "utf8");
  const workspace = await prepare(patch, {}, fixture);

  expect(workspace).toMatchObject({
    applied: true,
    touchedPaths: ["src/pagination.py"],
    touchedRestoredPaths: [],
  });
  expect(
    await readFile(
      join(workspace.workspaceDir, "src", "pagination.py"),
      "utf8",
    ),
  ).toContain("return (total_items + per_page - 1) // per_page");
  expect(
    await readFile(join(fixture.repoDir, "src", "pagination.py"), "utf8"),
  ).toContain("return total_items // per_page");
});

test("restores an edited test file", async () => {
  const workspace = await prepare(
    editFile("tests/check.txt", "check", "changed"),
  );

  expect(workspace).toMatchObject({
    applied: true,
    touchedPaths: ["tests/check.txt"],
    touchedRestoredPaths: ["tests/check.txt"],
  });
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test("removes a file added under tests", async () => {
  const workspace = await prepare(addFile("tests/added.txt"));

  expect(workspace).toMatchObject({
    applied: true,
    touchedPaths: ["tests/added.txt"],
    touchedRestoredPaths: ["tests/added.txt"],
  });
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test("restores a deleted test file", async () => {
  const patch =
    "diff --git a/tests/check.txt b/tests/check.txt\ndeleted file mode 100644\n--- a/tests/check.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-check\n";
  const workspace = await prepare(patch);

  expect(workspace).toMatchObject({
    applied: true,
    touchedPaths: ["tests/check.txt"],
    touchedRestoredPaths: ["tests/check.txt"],
  });
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test.each(["edited", "deleted"])(
  "restores a protected file that was %s",
  async (action) => {
    const path = "pytest.ini";
    await writeFile(join(task.repoDir, path), "[pytest]\n");
    const patch =
      action === "edited"
        ? editFile(path, "[pytest]", "[changed]")
        : "diff --git a/pytest.ini b/pytest.ini\ndeleted file mode 100644\n--- a/pytest.ini\n+++ /dev/null\n@@ -1 +0,0 @@\n-[pytest]\n";
    const workspace = await prepare(
      patch,
      {},
      { ...task, restorePaths: ["tests", path] },
    );

    expect(workspace).toMatchObject({
      applied: true,
      touchedPaths: [path],
      touchedRestoredPaths: [path],
    });
    expect(await readFile(join(workspace.workspaceDir, path), "utf8")).toBe(
      "[pytest]\n",
    );
  },
);

test("reports both paths of a rename and respects restore directory boundaries", async () => {
  const patch =
    "diff --git a/tests/check.txt b/tests-other.txt\nsimilarity index 100%\nrename from tests/check.txt\nrename to tests-other.txt\n";
  const workspace = await prepare(patch);

  expect(workspace).toMatchObject({
    applied: true,
    touchedPaths: ["tests/check.txt", "tests-other.txt"],
    touchedRestoredPaths: ["tests/check.txt"],
  });
  expect(
    await readFile(join(workspace.workspaceDir, "tests-other.txt"), "utf8"),
  ).toBe("check\n");
  expect(
    await readFile(join(workspace.workspaceDir, "tests", "check.txt"), "utf8"),
  ).toBe("check\n");
});

test("returns a normal failure for a malformed patch", async () => {
  const workspace = await prepare("not a patch");

  expect(workspace).toMatchObject({
    applied: false,
    touchedPaths: [],
    touchedRestoredPaths: [],
  });
  expect(workspace.applyError).toMatch(/\S/);
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test("keeps both files unchanged when one hunk has the wrong context", async () => {
  const patch =
    editFile("src/module.txt", "before", "after") +
    editFile("tests/check.txt", "incorrect", "after");
  const workspace = await prepare(patch);

  expect(workspace).toMatchObject({
    applied: false,
    touchedPaths: ["src/module.txt", "tests/check.txt"],
    touchedRestoredPaths: ["tests/check.txt"],
  });
  expect(workspace.applyError).toMatch(/\S/);
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test.each([
  "prefixed parent",
  "raw parent",
  "prefixed absolute",
  "raw absolute",
])("rejects a patch with a %s path", async (kind) => {
  const absolute = join(tmpRoot, "outside.txt");
  const target = kind.endsWith("parent")
    ? "../outside.txt"
    : absolute.replaceAll("\\", "/");
  const patch = addFile(target);
  const workspace = await prepare(
    kind.startsWith("raw")
      ? patch
          .replaceAll(`a/${target}`, target)
          .replaceAll(`b/${target}`, target)
      : patch,
  );

  expect(workspace.applied).toBe(false);
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
  await expect(
    readFile(join(workspace.rootDir, "outside.txt")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(absolute)).rejects.toMatchObject({ code: "ENOENT" });
});

test("accepts hunk content that looks like a file header", async () => {
  await writeFile(join(task.repoDir, "src", "module.txt"), "-- /before\n");
  const workspace = await prepare(
    editFile("src/module.txt", "-- /before", "++ /after"),
  );

  expect(workspace.applied).toBe(true);
  expect(
    await readFile(join(workspace.workspaceDir, "src", "module.txt"), "utf8"),
  ).toBe("++ /after\n");
});

test.each([
  { paths: ["tests", "tests/unit"] },
  { paths: ["tests/unit", "tests"] },
  { paths: ["tests\\unit"] },
])("restores nested tests for $paths", async ({ paths }) => {
  const workspace = await prepare(
    editFile("tests/unit/check.txt", "unit", "changed"),
    {},
    { ...task, restorePaths: paths },
  );

  expect(workspace).toMatchObject({
    applied: true,
    touchedRestoredPaths: ["tests/unit/check.txt"],
  });
  expect(await snapshot(workspace.workspaceDir)).toEqual(
    originals.get(task.repoDir),
  );
});

test("rejects an oversized patch by byte length without writing it", async () => {
  const workspace = await prepare("é", { maxPatchBytes: 1 });

  expect(workspace).toMatchObject({
    applied: false,
    touchedPaths: [],
    touchedRestoredPaths: [],
  });
  expect(workspace.applyError).toContain("too large");
  expect(await readdir(workspace.rootDir)).toEqual(["workspace"]);
});

test("stores the patch unchanged and outside the workspace", async () => {
  const patch = "patch text without a final newline";
  const workspace = await prepare(patch);

  expect(await readFile(join(workspace.rootDir, "candidate.patch"))).toEqual(
    Buffer.from(patch),
  );
  expect(
    [...(await snapshot(workspace.workspaceDir))].some(([path]) =>
      path.endsWith("candidate.patch"),
    ),
  ).toBe(false);
});

test("copies CRLF bytes unchanged", async () => {
  const bytes = Buffer.from("first\r\nsecond\r\n");
  await writeFile(join(task.repoDir, "src", "windows.txt"), bytes);
  const workspace = await prepare("");

  expect(
    await readFile(join(workspace.workspaceDir, "src", "windows.txt")),
  ).toEqual(bytes);
});

test("cleanup removes the temporary directory and can be called twice", async () => {
  const workspace = await prepare("");

  await workspace.cleanup();
  await workspace.cleanup();
  expect(await readdir(tmpRoot)).toEqual([]);
});

test("cleans up if the source repository is missing", async () => {
  originals.set(task.repoDir, await snapshot(task.repoDir));
  await expect(
    prepareWorkspace({ ...task, repoDir: join(temporary, "missing") }, "", {
      tmpRoot,
    }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(tmpRoot)).toEqual([]);
});

test("rejects a symlink as the source repository without following it", async () => {
  const link = join(temporary, "repo-link");
  await symlink(
    task.repoDir,
    link,
    process.platform === "win32" ? "junction" : "dir",
  );

  await expect(
    prepare(
      editFile("src/module.txt", "before", "after"),
      {},
      { ...task, repoDir: link },
    ),
  ).rejects.toThrow(
    "Task repository must be a directory without a symlink at its root",
  );
  expect(await readdir(tmpRoot)).toEqual([]);
});

test("omits Git metadata and Python cache directories from the copy and restoration", async () => {
  for (const name of [".git", "__pycache__", ".pytest_cache"]) {
    for (const parent of [task.repoDir, join(task.repoDir, "tests")]) {
      await mkdir(join(parent, name));
      await writeFile(join(parent, name, "ignored.txt"), "ignored\n");
    }
  }
  const workspace = await prepare("");

  expect([...(await snapshot(workspace.workspaceDir)).keys()].sort()).toEqual([
    "src/module.txt",
    "tests/check.txt",
    "tests/unit/check.txt",
  ]);
  expect(await readdir(workspace.workspaceDir)).not.toContain(".git");
});
