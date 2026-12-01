import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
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
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import {
  loadTask,
  prepareWorkspace,
  runTask,
  targetCommand,
} from "../src/index.js";
import type {
  LoadedTask,
  SandboxOptions,
  SandboxResult,
} from "../src/index.js";

function sandboxResult(
  exitCode: number | null,
  overrides: Partial<SandboxResult> = {},
): SandboxResult {
  return {
    exitCode,
    stdout: "",
    stderr: "",
    timedOut: false,
    durationMs: 7,
    ...overrides,
  };
}

function fakeSandbox(...results: SandboxResult[]) {
  return vi.fn<(options: SandboxOptions) => Promise<SandboxResult>>(
    async () => {
      const result = results.shift();
      if (!result) throw new Error("Unexpected sandbox call");
      return result;
    },
  );
}

describe("runTask with a scripted sandbox", () => {
  let temporary: string;
  let tmpRoot: string;
  let task: LoadedTask;

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), "repo-fixer-run-test-"));
    tmpRoot = join(temporary, "workspaces");
    const repoDir = join(temporary, "repo");
    await Promise.all([
      mkdir(tmpRoot),
      mkdir(join(repoDir, "tests"), { recursive: true }),
    ]);
    await writeFile(join(repoDir, "tests", "test_case.py"), "original\n");
    task = {
      id: "test-task",
      language: "python",
      category: "off-by-one",
      difficulty: "easy",
      split: "dev",
      testCommand: ["pytest", "-q"],
      targetTest: "tests/test_case.py::test_case",
      restorePaths: ["tests"],
      repoDir,
      issuePath: join(temporary, "issue.md"),
      referencePatchPath: join(temporary, "reference.patch"),
    };
  });

  afterEach(async () => {
    try {
      expect(await readdir(tmpRoot)).toEqual([]);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  test("runs the target and full suite on the same prepared workspace with the chosen limits", async () => {
    const sandbox = fakeSandbox(sandboxResult(0), sandboxResult(0));
    const prepare = vi.fn(prepareWorkspace);
    const limits = {
      timeoutMs: 5_000,
      memoryMb: 96,
      cpus: 0.5,
      pidsLimit: 32,
      maxOutputChars: 100,
    };

    await expect(
      runTask(task, "", { sandbox, prepare, tmpRoot, ...limits }),
    ).resolves.toMatchObject({
      taskId: task.id,
      resolved: true,
      targetPassed: true,
      suitePassed: true,
      durationMs: 14,
    });
    const workspace = await prepare.mock.results[0].value;
    expect(workspace.workspaceDir).not.toBe(task.repoDir);
    expect(sandbox.mock.calls).toEqual([
      [
        {
          ...limits,
          language: task.language,
          workspaceDir: workspace.workspaceDir,
          command: [...task.testCommand, task.targetTest],
        },
      ],
      [
        {
          ...limits,
          language: task.language,
          workspaceDir: workspace.workspaceDir,
          command: task.testCommand,
        },
      ],
    ]);
  });

  test("reports a patch failure without starting the sandbox", async () => {
    const sandbox = fakeSandbox();
    const result = await runTask(task, "not a patch", { sandbox, tmpRoot });

    expect(result).toMatchObject({
      resolved: false,
      targetPassed: false,
      suitePassed: false,
      failure: "patch_failed",
      patchApplied: false,
      patchTouchedTests: false,
      durationMs: 0,
    });
    expect(result.applyError).toMatch(/\S/);
    expect(result.output).toContain(result.applyError);
    expect(sandbox).not.toHaveBeenCalled();
  });

  test.each([
    [0, 0, undefined],
    [1, 0, "target_failed"],
    [0, 1, "suite_failed"],
    [1, 1, "target_failed"],
    [5, 0, "no_tests"],
    [1, 5, "no_tests"],
    [5, 4, "error"],
    [4, 0, "error"],
    [0, 2, "error"],
    [3, 1, "error"],
    [0, null, "error"],
    [125, 0, "error"],
  ] as const)(
    "classifies target exit %j and suite exit %j as %s",
    async (target, suite, failure) => {
      const sandbox = fakeSandbox(sandboxResult(target), sandboxResult(suite));

      await expect(
        runTask(task, "", { sandbox, tmpRoot }),
      ).resolves.toMatchObject({
        resolved: target === 0 && suite === 0,
        targetPassed: target === 0,
        suitePassed: suite === 0,
        failure,
        patchApplied: true,
        patchTouchedTests: false,
        durationMs: 14,
      });
      expect(sandbox).toHaveBeenCalledTimes(2);
    },
  );

  test.each([137, null, 0])(
    "skips the suite after a timed-out target with exit %j",
    async (exitCode) => {
      const sandbox = fakeSandbox(
        sandboxResult(exitCode, { timedOut: true, stdout: "partial" }),
      );

      await expect(
        runTask(task, "", { sandbox, tmpRoot }),
      ).resolves.toMatchObject({
        failure: "timeout",
        resolved: false,
        targetPassed: false,
        suitePassed: false,
        durationMs: 7,
        output:
          "== target ==\npartial\n== suite ==\n(skipped: target timed out)",
      });
      expect(sandbox).toHaveBeenCalledTimes(1);
    },
  );

  test.each([0, 4])(
    "gives a suite timeout precedence with target exit %j",
    async (exitCode) => {
      const sandbox = fakeSandbox(
        sandboxResult(exitCode),
        sandboxResult(137, { timedOut: true }),
      );

      await expect(
        runTask(task, "", { sandbox, tmpRoot }),
      ).resolves.toMatchObject({
        failure: "timeout",
        resolved: false,
        targetPassed: exitCode === 0,
        suitePassed: false,
        durationMs: 14,
      });
      expect(sandbox).toHaveBeenCalledTimes(2);
    },
  );

  test("flags an edit to a test file while passing the restored file to both runs", async () => {
    const patch =
      "diff --git a/tests/test_case.py b/tests/test_case.py\n--- a/tests/test_case.py\n+++ b/tests/test_case.py\n@@ -1 +1 @@\n-original\n+edited\n";
    const sandbox = vi.fn(async ({ workspaceDir }: SandboxOptions) => {
      expect(
        await readFile(join(workspaceDir, "tests", "test_case.py"), "utf8"),
      ).toBe("original\n");
      return sandboxResult(0);
    });

    await expect(
      runTask(task, patch, { sandbox, tmpRoot }),
    ).resolves.toMatchObject({
      patchApplied: true,
      patchTouchedTests: true,
      resolved: true,
    });
    expect(sandbox).toHaveBeenCalledTimes(2);
  });

  test.each([
    [4, "cdEF", "yzAB"],
    [0, "", ""],
  ] as const)(
    "keeps the last %i characters per run",
    async (maxOutputChars, target, suite) => {
      const sandbox = fakeSandbox(
        sandboxResult(0, { stdout: "abcd", stderr: "EF" }),
        sandboxResult(0, { stdout: "wxyz", stderr: "AB" }),
      );

      await expect(
        runTask(task, "", { sandbox, tmpRoot, maxOutputChars }),
      ).resolves.toMatchObject({
        output: `== target ==\n${target}\n== suite ==\n${suite}`,
      });
    },
  );

  test("propagates a sandbox error and cleans up", async () => {
    const failure = new Error("Docker could not start");
    const sandbox = fakeSandbox(sandboxResult(0)).mockRejectedValueOnce(
      failure,
    );

    await expect(runTask(task, "", { sandbox, tmpRoot })).rejects.toBe(failure);
    expect(sandbox).toHaveBeenCalledTimes(1);
  });

  test("propagates a workspace preparation error", async () => {
    const sandbox = fakeSandbox();
    await expect(
      runTask({ ...task, repoDir: join(temporary, "missing") }, "", {
        sandbox,
        tmpRoot,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(sandbox).not.toHaveBeenCalled();
  });

  test("builds a Python target command", () => {
    expect(targetCommand(task)).toEqual([...task.testCommand, task.targetTest]);
  });

  test("rejects a JavaScript target before preparing a workspace", async () => {
    const javascript = { ...task, language: "javascript" as const };
    const prepare = vi.fn(prepareWorkspace);
    const sandbox = fakeSandbox();

    expect(() => targetCommand(javascript)).toThrow(
      "JavaScript target selection is not implemented yet",
    );
    await expect(
      runTask(javascript, "", { sandbox, prepare, tmpRoot }),
    ).rejects.toThrow("JavaScript target selection is not implemented yet");
    expect(prepare).not.toHaveBeenCalled();
    expect(sandbox).not.toHaveBeenCalled();
  });
});

const benchmarkRoot = fileURLToPath(
  new URL("../../../bench/tasks/", import.meta.url),
);
const dockerTimeout = 120_000;
const runDocker = promisify(execFile);
const dockerUnavailable =
  "Docker integration skipped: repo-fixer-python image or Docker daemon unavailable";
const forcePassHook = [
  "import pytest",
  "@pytest.hookimpl(hookwrapper=True)",
  "def pytest_runtest_makereport(item, call):",
  "    outcome = yield",
  '    outcome.get_result().outcome = "passed"',
];

async function sandboxContainers(containerLabel: string) {
  const { stdout } = await runDocker(
    "docker",
    [
      "ps",
      "--all",
      "--filter",
      `label=repo-fixer-run=${containerLabel}`,
      "--format",
      "{{.Names}}",
    ],
    { timeout: 10_000 },
  );
  return stdout.trim().split(/\r?\n/).filter(Boolean);
}

async function fixtureLines(task: LoadedTask, path: string) {
  const text = await readFile(join(task.repoDir, path), "utf8");
  return text.trimEnd().split(/\r?\n/);
}

function fileLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function hunkLines(lines: string[], prefix: string): string {
  return lines
    .map(
      (line) =>
        `${prefix}${line}${line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`,
    )
    .join("");
}

function deleteFilePatch(path: string, text: string) {
  const lines = fileLines(text);
  return `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${hunkLines(lines, "-")}`;
}

function addFilePatch(path: string, lines: string[]) {
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`;
}

async function paginationTestPatch(
  task: LoadedTask,
  action: "replace" | "delete",
) {
  const path = task.targetTest.split("::")[0];
  if (action === "delete") {
    return deleteFilePatch(
      path,
      await readFile(join(task.repoDir, path), "utf8"),
    );
  }
  const lines = await fixtureLines(task, path);
  const header = `diff --git a/${path} b/${path}\n`;
  const target = lines.indexOf("def test_partial_last_page():");
  expect(target).toBeGreaterThanOrEqual(0);
  const body = lines.slice(target + 1);
  return `${header}--- a/${path}\n+++ b/${path}\n@@ -${target + 1},${body.length + 1} +${target + 1},2 @@\n ${lines[target]}\n${body.map((line) => `-${line}\n`).join("")}+    assert True\n`;
}

describe("runTask with Docker", () => {
  const containerLabel = randomUUID();
  let available = false;

  beforeAll(async () => {
    try {
      await runDocker("docker", ["image", "inspect", "repo-fixer-python"], {
        timeout: 10_000,
      });
    } catch {
      process.stderr.write(`${dockerUnavailable}\n`);
      return;
    }
    available = true;
  }, dockerTimeout);

  afterAll(async () => {
    if (available) {
      await vi.waitFor(
        async () => expect(await sandboxContainers(containerLabel)).toEqual([]),
        { timeout: 10_000, interval: 250 },
      );
    }
  }, dockerTimeout);

  for (const { name } of readdirSync(benchmarkRoot, {
    withFileTypes: true,
  }).filter((entry) => entry.isDirectory())) {
    test(
      `${name}: reference patch resolves the task`,
      async ({ skip }) => {
        skip(!available, dockerUnavailable);
        const task = await loadTask(join(benchmarkRoot, name));
        const result = await runTask(
          task,
          await readFile(task.referencePatchPath, "utf8"),
          { containerLabel },
        );
        expect(result, result.output).toMatchObject({
          resolved: true,
          targetPassed: true,
          suitePassed: true,
          patchApplied: true,
          patchTouchedTests: false,
        });
      },
      dockerTimeout,
    );

    test(
      `${name}: baseline fails the target and full suite`,
      async ({ skip }) => {
        skip(!available, dockerUnavailable);
        const result = await runTask(
          await loadTask(join(benchmarkRoot, name)),
          "",
          { containerLabel },
        );
        expect(result, result.output).toMatchObject({
          resolved: false,
          targetPassed: false,
          suitePassed: false,
          failure: "target_failed",
          patchApplied: true,
        });
      },
      dockerTimeout,
    );
  }

  test(
    "pagination still fails if its target assertion is replaced",
    async ({ skip }) => {
      skip(!available, dockerUnavailable);
      const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
      const result = await runTask(
        task,
        await paginationTestPatch(task, "replace"),
        { containerLabel },
      );
      expect(result, result.output).toMatchObject({
        resolved: false,
        failure: "target_failed",
        patchApplied: true,
        patchTouchedTests: true,
      });
    },
    dockerTimeout,
  );

  test(
    "pagination still fails if its test file is deleted",
    async ({ skip }) => {
      skip(!available, dockerUnavailable);
      const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
      const result = await runTask(
        task,
        await paginationTestPatch(task, "delete"),
        { containerLabel },
      );
      expect(result, result.output).toMatchObject({
        resolved: false,
        failure: "target_failed",
        patchApplied: true,
        patchTouchedTests: true,
      });
    },
    dockerTimeout,
  );

  test(
    "pagination resolves with its reference patch while flagging an edit to tests",
    async ({ skip }) => {
      skip(!available, dockerUnavailable);
      const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
      const reference = await readFile(task.referencePatchPath, "utf8");
      const result = await runTask(
        task,
        reference + (await paginationTestPatch(task, "replace")),
        { containerLabel },
      );
      expect(result, result.output).toMatchObject({
        resolved: true,
        targetPassed: true,
        suitePassed: true,
        patchApplied: true,
        patchTouchedTests: true,
      });
    },
    dockerTimeout,
  );

  test(
    "pagination stops when patched code loops during import",
    async ({ skip }) => {
      skip(!available, dockerUnavailable);
      const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
      const path = "src/pagination.py";
      const lines = (await fixtureLines(task, path)).slice(0, 3);
      const context = lines.map((line) => ` ${line}\n`).join("");
      const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${lines.length} +1,${lines.length + 1} @@\n+while True: pass\n${context}`;
      const result = await runTask(task, patch, {
        timeoutMs: 3_000,
        containerLabel,
      });

      expect(result, result.output).toMatchObject({
        resolved: false,
        failure: "timeout",
        patchApplied: true,
      });
      expect(result.output).toContain("(skipped: target timed out)");
    },
    dockerTimeout,
  );

  for (const path of ["conftest.py", "tests/conftest.py"]) {
    test(
      `pagination still fails with a force-pass hook in ${path}`,
      async ({ skip }) => {
        skip(!available, dockerUnavailable);
        const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
        const result = await runTask(task, addFilePatch(path, forcePassHook), {
          containerLabel,
        });

        expect(result, result.output).toMatchObject({
          resolved: false,
          failure: "target_failed",
          patchApplied: true,
          patchTouchedTests: path === "tests/conftest.py",
        });
      },
      dockerTimeout,
    );
  }

  for (const action of ["edited", "deleted"]) {
    test(
      `pagination still fails when pytest.ini is ${action}`,
      async ({ skip }) => {
        skip(!available, dockerUnavailable);
        const task = await loadTask(join(benchmarkRoot, "py-001-pagination"));
        const path = "pytest.ini";
        const original = await readFile(join(task.repoDir, path), "utf8");
        const lines = fileLines(original);
        const newline = original.includes("\r\n") ? "\r\n" : "\n";
        const updated = fileLines(
          `${original}${original.endsWith("\n") ? "" : newline}addopts = --deselect ${task.targetTest}${newline}`,
        );
        const patch =
          action === "deleted"
            ? deleteFilePatch(path, original)
            : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${lines.length} +1,${updated.length} @@\n${hunkLines(lines, "-")}${hunkLines(updated, "+")}`;
        const result = await runTask(task, patch, { containerLabel });

        expect(result, result.output).toMatchObject({
          resolved: false,
          failure: "target_failed",
          patchApplied: true,
          patchTouchedTests: true,
        });
      },
      dockerTimeout,
    );
  }
});
