import { execFileSync } from "node:child_process";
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
import { pathToFileURL } from "node:url";
import type { Database } from "@repo-fixer/harness";
import { verifyWorkspaceSuite } from "@repo-fixer/harness";
import type { LlmClient, ToolCall } from "@repo-fixer/llm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "../src/cli.js";
import { runAgent } from "../src/agent.js";
import { runFixIssue } from "../src/fix-issue.js";
import { applyAndCheckIssuePatch, cloneIssueRepo } from "../src/issue-git.js";
import { createIssueGitHub, parseIssueUrl } from "../src/issue-github.js";
import { getPrompt } from "../src/prompts.js";
import { startSession } from "../src/session.js";

vi.setConfig({ testTimeout: 30_000 });

const url = "https://github.com/Test-Owner/example.repo/issues/7";
const issue = parseIssueUrl(url);
const args = ["--issue", url, "--no-db"];
const token = "fake-GitHub-credential-987654";
const llmKey = "fake-llm-secret-987";
const databaseUrl = "postgres://user:database-password@localhost/db";
const patchName = "fix-issue-Test-Owner-example.repo-7.patch";
let root: string;
let working: string;
let temp: string;
let bare: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "repo-fixer-issue-test-"));
  working = join(root, "working");
  temp = join(root, "tmp");
  bare = join(root, "remote.git");
  await mkdir(join(working, "tests"), { recursive: true });
  await mkdir(join(working, ".github"), { recursive: true });
  await mkdir(temp);
  await writeFile(join(working, "app.py"), "VALUE = 1\n");
  await writeFile(
    join(working, "tests", "test_app.py"),
    "from app import VALUE\n\ndef test_value(expected_value):\n    assert VALUE == expected_value\n",
  );
  await writeFile(
    join(working, "conftest.py"),
    "import pytest\n\n@pytest.fixture\ndef expected_value():\n    return 2\n",
  );
  await writeFile(join(working, ".github", "ci.yml"), "before\n");
  await writeFile(join(working, "pytest.ini"), "[pytest]\npythonpath = .\n");
  git(working, "init", "--initial-branch=main");
  git(working, "config", "user.name", "Fixture User");
  git(working, "config", "user.email", "fixture@example.invalid");
  git(working, "config", "core.autocrlf", "false");
  git(working, "add", "-A");
  git(working, "commit", "-m", "fixture");
  git(root, "clone", "--bare", working, bare);
  vi.stubEnv("GITHUB_TOKEN", "");
  vi.stubEnv("LLM_API_KEY", llmKey);
  vi.stubEnv("DATABASE_URL", databaseUrl);
  vi.stubEnv("LLM_MODEL", "fixture-model");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    expect(await readdir(temp)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function setup({
  passed = true,
  writable = true,
  beforeEdit = [],
  callSuite = false,
}: {
  passed?: boolean;
  writable?: boolean;
  beforeEdit?: ToolCall[];
  callSuite?: boolean;
} = {}) {
  const request = vi.fn<typeof fetch>(async (input) => {
    const endpoint = String(input);
    if (endpoint.endsWith("/issues/7"))
      return Response.json({
        title: "Correct the displayed value",
        body:
          "Current output is wrong. " +
          token +
          " " +
          llmKey +
          " " +
          databaseUrl,
        state: "open",
      });
    if (endpoint.endsWith("/pulls")) return Response.json({ number: 12 });
    return Response.json({
      private: false,
      default_branch: "main",
      permissions: { push: writable },
    });
  });
  const complete = vi.fn<LlmClient["complete"]>();
  const rounds: ToolCall[][] = [
    [
      ...beforeEdit,
      {
        id: "edit_file",
        name: "edit_file",
        arguments: {
          path: "app.py",
          old_string: "VALUE = 1",
          new_string: "VALUE = 2",
        },
      },
    ],
    ...(callSuite ? [[{ id: "suite", name: "run_tests", arguments: {} }]] : []),
    [
      {
        id: "submit",
        name: "submit",
        arguments: {
          summary: "Fixed the value. " + token + " " + "a".repeat(1020),
        },
      },
    ],
  ];
  for (const toolCalls of rounds) {
    complete.mockResolvedValueOnce({
      text: "",
      toolCalls,
      finishReason: "tool_calls",
      usage: { inputTokens: 1, outputTokens: 1 },
      cached: false,
      latencyMs: 0,
      totalMs: 0,
    });
  }
  const verify = vi.fn<typeof verifyWorkspaceSuite>(async (task, repoDir) => ({
    taskId: task.id,
    output: await readFile(join(repoDir, "app.py"), "utf8"),
    durationMs: 20,
    patchApplied: true,
    patchTouchedTests: false,
    resolved: passed,
    targetPassed: false,
    suitePassed: passed,
    ...(!passed && { failure: "suite_failed" as const }),
  }));
  const stdout = vi.fn<(line: string) => void>();
  const stderr = vi.fn<(line: string) => void>();
  return {
    complete,
    request,
    verify,
    stdout,
    stderr,
    deps: {
      fetch: request,
      verify,
      cwd: working,
      tmpRoot: temp,
      cloneSource: () => pathToFileURL(bare).href,
      makeClient: () => ({ complete }),
      stdout,
      stderr,
      quota: () => "Quota guard: test",
    },
  };
}

function branches() {
  return git(
    bare,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ).trim();
}

test("strictly accepts GitHub issue URLs", () => {
  expect(issue).toEqual({
    url,
    owner: "Test-Owner",
    repo: "example.repo",
    number: "7",
  });
  for (const bad of [
    url.replace("https", "http"),
    url.replace("/issues/", "/pull/"),
    url + "?q=1",
    url + "\n",
    url + "/",
    url + "#fragment",
    url.replace("github.com", "github.com.fake"),
    url.replace("github.com", "user@github.com"),
    url.replace("Test-Owner", "-owner"),
    url.replace("example.repo", ".."),
    url.replace("/7", "/0"),
    url.replace("/issues/", "/ISSUES/"),
  ])
    expect(() => parseIssueUrl(bad)).toThrow("GitHub issue URL");
});

test("uses only the Authorization header for GitHub credentials and fixes error messages", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ title: "title", body: "x".repeat(8001), state: "open" }),
    )
    .mockRejectedValueOnce(new Error(token))
    .mockResolvedValueOnce(Response.json({ state: "closed", title: "title" }))
    .mockResolvedValueOnce(
      Response.json({ state: "open", title: "title", pull_request: {} }),
    );
  const github = createIssueGitHub(issue, token, request);
  expect((await github.issue(false)).body).toHaveLength(8000);
  const [endpoint, options] = request.mock.calls[0];
  expect(endpoint).toBe(
    "https://api.github.com/repos/Test-Owner/example.repo/issues/7",
  );
  expect(new Headers(options?.headers).get("Authorization")).toBe(
    "Bearer " + token,
  );
  expect(options?.body).toBeUndefined();
  expect(options?.redirect).toBe("error");
  await expect(github.issue(false)).rejects.toThrow(
    /^Could not fetch the GitHub issue\.$/,
  );
  await expect(github.issue(false)).rejects.toThrow("The issue is closed.");
  await expect(github.issue(true)).rejects.toThrow(
    "The URL refers to a pull request.",
  );
});

test("dry run grades the applied patch, writes it locally, and never pushes", async () => {
  const { deps, verify, request, stdout, complete } = setup();
  expect(await runFixIssue([...args, "--json"], deps)).toBe(0);
  expect(await readFile(join(working, patchName), "utf8")).toContain(
    "+VALUE = 2",
  );
  await expect(verify.mock.results[0].value).resolves.toMatchObject({
    output: "VALUE = 2\n",
  });
  expect(verify.mock.calls[0][0]).toMatchObject({
    testCommand: ["pytest", "-q"],
    targetTest: "",
  });
  expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({
    branch: "repo-fixer/issue-7",
    testResult: "pytest passed.",
  });
  expect(branches()).toBe("main");
  expect(
    request.mock.calls.every(([, options]) => options?.method === "GET"),
  ).toBe(true);
  expect(
    new Headers(request.mock.calls[0][1]?.headers).has("Authorization"),
  ).toBe(false);
  expect(complete.mock.calls[0][0].messages[0].content).toBe(
    getPrompt("v3").text,
  );
  expect(complete.mock.calls[0][0].tools?.map(({ name }) => name)).toContain(
    "run_tests",
  );
});

test("refuses an existing patch before network, clone, agent or verification work", async () => {
  const { deps, request, verify, stderr } = setup();
  const run = vi.fn<typeof runAgent>();
  const cloneSource = vi.fn(deps.cloneSource);
  const makeClient = vi.fn(deps.makeClient);
  await writeFile(join(working, patchName), "keep me\n");
  expect(
    await runFixIssue(args, { ...deps, run, cloneSource, makeClient }),
  ).toBe(2);
  expect(stderr.mock.calls).toEqual([
    [`Patch file already exists: ${patchName}. Move or delete it first.`],
  ]);
  for (const call of [request, cloneSource, makeClient, run, verify])
    expect(call).not.toHaveBeenCalled();
  expect(await readFile(join(working, patchName), "utf8")).toBe("keep me\n");
});

test.each([
  ["--run-tests", true],
  ["--no-run-tests", false],
] as const)(
  "uses %s for test tools while still verifying the patch",
  async (flag, enabled) => {
    const { deps, verify, complete } = setup();
    expect(await runFixIssue([...args, flag, "--prompt", "v2"], deps)).toBe(0);
    expect(complete.mock.calls[0][0].messages[0].content).toBe(
      getPrompt("v2").text,
    );
    expect(
      complete.mock.calls[0][0].tools?.some(({ name }) => name === "run_tests"),
    ).toBe(enabled);
    expect(verify).toHaveBeenCalledOnce();
  },
);

test.each(["direct", "mcp"] as const)(
  "keeps Git metadata outside the writable workspace in %s mode",
  async (toolMode) => {
    const { deps, complete } = setup({
      beforeEdit: [".git/config", "nested/.GiT/hooks/pre-commit"].map(
        (path, index) => ({
          id: "git-" + index,
          name: "edit_file",
          arguments: {
            path,
            old_string: "bare = false",
            new_string: "bare = true",
          },
        }),
      ),
    });
    const seen = vi.fn();
    expect(
      await runFixIssue([...args, "--tools", toolMode], {
        ...deps,
        run: (options) =>
          runAgent({
            ...options,
            startSession: async (task, sessionOptions) => {
              const config = join(task.repoDir, ".git", "config");
              const before = await readFile(config, "utf8");
              const session = await startSession(task, sessionOptions);
              try {
                expect(await readdir(session.workspaceDir)).not.toContain(
                  ".git",
                );
                seen();
                return {
                  ...session,
                  async diff() {
                    expect(await readFile(config, "utf8")).toBe(before);
                    return session.diff();
                  },
                };
              } catch (error) {
                await session.cleanup();
                throw error;
              }
            },
          }),
      }),
    ).toBe(0);
    expect(seen).toHaveBeenCalledOnce();
    for (const id of ["git-0", "git-1"])
      expect(complete.mock.calls[1][0].messages).toContainEqual({
        role: "tool",
        toolCallId: id,
        content: "Path is reserved.",
      });
    const patch = await readFile(join(working, patchName), "utf8");
    expect(patch).toContain("+VALUE = 2");
    expect(patch).not.toMatch(/\.git|bare = true/i);
  },
);

test("pushes a new branch and opens only a draft, with secrets redacted", async () => {
  vi.stubEnv("GITHUB_TOKEN", token);
  const { deps, request, stdout, stderr, complete } = setup();
  expect(
    await runFixIssue(
      [...args, "--open-pr", "--base", "main", "--tools", "mcp"],
      deps,
    ),
  ).toBe(0);
  expect(branches()).toBe("main\nrepo-fixer/issue-7");
  expect(git(bare, "show", "repo-fixer/issue-7:app.py")).toBe("VALUE = 2\n");
  expect(
    git(
      bare,
      "log",
      "-1",
      "--format=%s%x00%b%x00%an",
      "repo-fixer/issue-7",
    ).trim(),
  ).toBe("fix: Correct the displayed value (#7)\0\0Fixture User");
  const [endpoint, requestOptions] = request.mock.calls.at(-1)!;
  expect(String(endpoint)).toMatch(/\/pulls$/);
  const pr = JSON.parse(String(requestOptions?.body));
  expect(pr).toMatchObject({
    draft: true,
    head: "repo-fixer/issue-7",
    base: "main",
  });
  expect(pr.body).toContain("Refs #7");
  expect(pr.body).toContain("Tool mode: mcp");
  expect(pr.body).toContain("Model: fixture-model");
  const visible = JSON.stringify({
    stdout: stdout.mock.calls,
    stderr: stderr.mock.calls,
    messages: complete.mock.calls,
    pr,
  });
  for (const secret of [token, llmKey, databaseUrl, "database-password"])
    expect(visible).not.toContain(secret);
  expect(await readdir(working)).not.toContain(patchName);
});

test("does not push when pytest fails and saves the candidate patch", async () => {
  vi.stubEnv("GITHUB_TOKEN", token);
  const { deps, request } = setup({ passed: false });
  expect(await runFixIssue([...args, "--open-pr"], deps)).toBe(1);
  expect(await readFile(join(working, patchName), "utf8")).toContain(
    "+VALUE = 2",
  );
  expect(branches()).toBe("main");
  expect(
    request.mock.calls.every(([, options]) => options?.method === "GET"),
  ).toBe(true);
});

test("loads the repo's conftest fixture for both Docker suite paths", async ({
  skip,
}) => {
  try {
    execFileSync("docker", ["image", "inspect", "repo-fixer-python"], {
      stdio: "ignore",
    });
  } catch {
    skip("Issue grading integration needs Docker and repo-fixer-python.");
  }
  const { deps, stdout, complete } = setup({ callSuite: true });
  expect(
    await runFixIssue(args, { ...deps, verify: verifyWorkspaceSuite }),
  ).toBe(0);
  expect(stdout.mock.calls.flat().join("\n")).toContain("pytest passed.");
  expect(complete.mock.calls[2][0].messages.at(-1)).toMatchObject({
    role: "tool",
    toolCallId: "suite",
    content: expect.stringContaining("1 passed"),
  });
  expect(branches()).toBe("main");
});

test.each(["tests/test_app.py", ".github/ci.yml"])(
  "refuses a staged change to %s",
  async (path) => {
    vi.stubEnv("GITHUB_TOKEN", token);
    const { deps, verify, stderr } = setup();
    await writeFile(join(working, path), "changed\n");
    const patch = git(working, "diff", "--", path);
    expect(
      await runFixIssue([...args, "--open-pr"], {
        ...deps,
        run: async () => ({
          patch,
          stopReason: "submitted",
          rounds: 1,
          tokensIn: 0,
          tokensOut: 0,
          modelCalls: 0,
          cachedCalls: 0,
          steps: [],
          promptVersion: "v1",
          config: {
            maxRounds: 12,
            maxConsecutiveToolErrors: 6,
            roundWarning: false,
            runTests: false,
            toolMode: "direct",
          },
        }),
      }),
    ).toBe(1);
    expect(stderr.mock.calls.flat().join("\n")).toContain(
      "protected or hidden path",
    );
    expect(verify).not.toHaveBeenCalled();
    expect(branches()).toBe("main");
  },
);

test("requires write access before any clone or agent work", async () => {
  vi.stubEnv("GITHUB_TOKEN", token);
  const { deps, request, complete, stderr } = setup({ writable: false });
  const cloneSource = vi.fn(deps.cloneSource);
  expect(
    await runFixIssue([...args, "--open-pr"], { ...deps, cloneSource }),
  ).toBe(2);
  expect(request).toHaveBeenCalledTimes(1);
  expect(cloneSource).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  expect(stderr.mock.calls.flat().join("\n")).toContain(
    "repository write access",
  );
});

test("records the issue URL in the run config", async () => {
  const { deps } = setup();
  const db = {
    recordRun: vi.fn<Database["recordRun"]>().mockResolvedValue("recorded"),
    recordSteps: vi.fn<Database["recordSteps"]>().mockResolvedValue(undefined),
    close: vi.fn<Database["close"]>().mockResolvedValue(undefined),
  };
  expect(
    await runFixIssue(["--issue", url], {
      ...deps,
      makeDatabase: () => db as unknown as Database,
    }),
  ).toBe(0);
  expect(db.recordRun.mock.calls[0][2]).toMatchObject({
    namespace: "fix-issue",
    config: { issueUrl: url },
  });
  expect(db.close).toHaveBeenCalledOnce();
});

test.each([
  { content: Buffer.from([0, 1, 2]), message: "binary or non-text" },
  { content: "changed\n".repeat(201), message: "200 changed-line limit" },
])(
  "rejects patches that violate the $message rule",
  async ({ content, message }) => {
    const checkout = join(root, "verify-checkout");
    await cloneIssueRepo(root, checkout, pathToFileURL(bare).href, "main");
    await writeFile(join(working, "app.py"), content);
    const patch = git(working, "diff", "--binary", "--", "app.py");
    await expect(applyAndCheckIssuePatch(checkout, patch)).rejects.toThrow(
      message,
    );
  },
);

test("returns usage errors before creating an LLM client", async () => {
  const stderr = vi.fn<(line: string) => void>();
  const createClient = vi.fn();
  for (const command of [
    ["--issue", url.replace("/issues/", "/pull/")],
    [...args, "--unknown"],
    [...args, "--open-pr"],
  ]) {
    expect(
      await main(["fix-issue", ...command], { stderr, createClient }),
    ).toBe(2);
  }
  expect(createClient).not.toHaveBeenCalled();
  expect(stderr.mock.calls.flat().join("\n")).toMatch(
    /Usage: agent fix-issue[\s\S]+GITHUB_TOKEN/,
  );
});
