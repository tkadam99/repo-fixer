import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTask, runTask } from "@repo-fixer/harness";
import type { LoadedTask } from "@repo-fixer/harness";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createToolbox, startSession } from "../src/index.js";
import type { Session } from "../src/index.js";

let tmpRoot: string;
let session: Session | undefined;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "repo-fixer-session-test-"));
  session = undefined;
});

afterEach(async () => {
  try {
    await session?.cleanup();
    expect(
      (await readdir(tmpRoot)).filter((name) =>
        name.startsWith("repo-fixer-ws-"),
      ),
    ).toEqual([]);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

function command(program: string, args: string[], cwd = tmpRoot) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toUpperCase().startsWith("GIT_"),
    ),
  );
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      stdio: "ignore",
      timeout: 10_000,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
        GIT_CEILING_DIRECTORIES: tmpRoot,
      },
    });
    child.once("error", reject);
    child.once("close", resolve);
  });
}

async function fixture(): Promise<LoadedTask> {
  const repoDir = join(tmpRoot, "repo");
  await mkdir(join(repoDir, "tests"), { recursive: true });
  await writeFile(join(repoDir, "main.py"), "value = 1\n");
  await writeFile(join(repoDir, "tests", "test_main.py"), "assert True\n");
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
    issuePath: join(tmpRoot, "issue.md"),
    referencePatchPath: join(tmpRoot, "reference.patch"),
  };
}

test("exports a toolbox edit as a patch Git can apply to a fresh copy", async () => {
  const task = await fixture();
  session = await startSession(task, { tmpRoot });
  const tools = createToolbox({
    workspaceDir: session.workspaceDir,
    protectedPaths: task.restorePaths,
  });
  const result = await tools.execute({
    id: "edit",
    name: "edit_file",
    arguments: {
      path: "main.py",
      old_string: "value = 1",
      new_string: "value = 2",
    },
  });
  expect(result.isError).toBe(false);
  const patch = await session.diff();
  expect(patch).toContain("-value = 1\n+value = 2\n");
  expect(patch).not.toContain("tests/");
  const fresh = join(tmpRoot, "fresh");
  await cp(task.repoDir, fresh, { recursive: true });
  await writeFile(task.referencePatchPath, patch);
  expect(
    await command(
      "git",
      ["-c", "core.autocrlf=false", "apply", task.referencePatchPath],
      fresh,
    ),
  ).toBe(0);
  expect(await readFile(join(fresh, "main.py"), "utf8")).toBe("value = 2\n");
  expect(await readFile(join(task.repoDir, "main.py"), "utf8")).toBe(
    "value = 1\n",
  );
}, 30_000);

test("returns an empty diff before edits", async () => {
  session = await startSession(await fixture(), { tmpRoot });
  expect(await session.diff()).toBe("");
}, 30_000);

test("cleanup removes the session workspace and can be called twice", async () => {
  session = await startSession(await fixture(), { tmpRoot });
  const { workspaceDir } = session;
  await session.cleanup();
  await session.cleanup();
  await expect(readdir(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

test("does not include protected tests in the patch", async () => {
  const task = await fixture();
  session = await startSession(task, { tmpRoot });
  const tools = createToolbox({
    workspaceDir: session.workspaceDir,
    protectedPaths: task.restorePaths,
  });
  expect(
    await tools.execute({
      id: "edit",
      name: "edit_file",
      arguments: {
        path: "tests/test_main.py",
        old_string: "True",
        new_string: "False",
      },
    }),
  ).toMatchObject({ isError: true });
  expect(await session.diff()).toBe("");
}, 30_000);

test("cleans up the copied workspace when Git initialization fails", async () => {
  const task = await fixture();
  vi.stubEnv("PATH", tmpRoot);
  try {
    await expect(startSession(task, { tmpRoot })).rejects.toThrow(
      "Could not start git init.",
    );
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);

test("grades pagination from a toolbox edit and from an empty diff", async ({
  skip,
}) => {
  if (
    (await command("docker", ["image", "inspect", "repo-fixer-python"]).catch(
      () => null,
    )) !== 0
  ) {
    const reason =
      "Pagination integration skipped: Docker or repo-fixer-python image unavailable.";
    process.stderr.write(`${reason}\n`);
    skip(reason);
  }
  const task = await loadTask(
    fileURLToPath(
      new URL("../../../bench/tasks/py-001-pagination/", import.meta.url),
    ),
  );
  session = await startSession(task, { tmpRoot });
  const empty = await session.diff();
  expect(empty).toBe("");
  const baseline = await runTask(task, empty, { tmpRoot });
  expect(baseline, baseline.output).toMatchObject({
    resolved: false,
    failure: "target_failed",
  });

  const tools = createToolbox({
    workspaceDir: session.workspaceDir,
    protectedPaths: task.restorePaths,
  });
  const edit = await tools.execute({
    id: "edit",
    name: "edit_file",
    arguments: {
      path: "src/pagination.py",
      old_string: "    return total_items // per_page",
      new_string: "    return (total_items + per_page - 1) // per_page",
    },
  });
  expect(edit, edit.content).toMatchObject({ isError: false });
  const patch = await session.diff();
  const result = await runTask(task, patch, { tmpRoot });
  expect(result, result.output).toMatchObject({
    resolved: true,
    patchTouchedTests: false,
  });
}, 120_000);
