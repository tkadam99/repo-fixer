import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// Vitest loads the source. The scripts project type-checks it outside the agent rootDir.
const scriptPath = "../../../scripts/ci-smoke.js";
type SpawnProcess = (command: string, args: string[], cwd: string) => Promise<{
  code: number | null;
  stdout: string;
}>;
const { main } = (await import(scriptPath)) as {
  main(args: string[], deps: {
    root: string;
    spawnProcess: SpawnProcess;
    stderr: (line: string) => void;
    env: NodeJS.ProcessEnv;
    envPath?: string;
    retryDelayMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
  }): Promise<number>;
};

const taskIds = [
  "py-001-pagination", "py-003-null-email", "py-005-shared-default",
  "py-007-username-regex", "py-011-free-shipping",
];
const settings = { prompt: "v3", runTests: true, tools: "direct", maxRounds: 15 };
const output = "results/smoke.json";
const hash = "a".repeat(40);
const apiKey = "private-example-secret";
const baseUrl = "https://private.invalid/v1";
let root: string;

async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value) + "\n", "utf8");
}

async function writeTask(id: string, split: string) {
  await writeJson(join(root, "bench", "tasks", id, "task.json"), { id, split });
}

async function writeManifest(ids: string[]) {
  await writeJson(join(root, "bench", "smoke.json"), { schemaVersion: 1, taskIds: ids, settings });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "repo-fixer-ci-smoke-"));
  await writeManifest(taskIds);
  await Promise.all(taskIds.map((id) => writeTask(id, "dev")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function reply(id: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    taskId: id, resolved: true, stopReason: "submitted", failure: null,
    rounds: 4, tokensIn: 100, tokensOut: 20, modelCalls: 2, cachedCalls: 2,
    ...overrides,
  }) + "\n";
}

function fixture(agent: (id: string) => Promise<Awaited<ReturnType<SpawnProcess>>> = async (id) => ({
  code: 0, stdout: reply(id),
})) {
  const stderr = vi.fn<(line: string) => void>();
  const spawnProcess = vi.fn<SpawnProcess>(async (command, args) =>
    command === "git" ? { code: 0, stdout: hash + "\n" } : agent(args[3]),
  );
  const env = { LLM_MODEL: "example-model", LLM_API_KEY: apiKey, LLM_BASE_URL: baseUrl };
  const sleep = vi.fn<(milliseconds: number) => Promise<void>>().mockResolvedValue(undefined);
  const run = (options: { env?: NodeJS.ProcessEnv; envPath?: string; retryDelayMs?: number } = {}) =>
    main(["--out", output], { root, spawnProcess, stderr, env, sleep, ...options });
  const read = async () => JSON.parse(await readFile(join(root, output), "utf8"));
  return { run, read, spawnProcess, stderr, sleep };
}

test("writes results for every task in manifest order and records the commit", async () => {
  const { run, read, spawnProcess, stderr, sleep } = fixture();
  expect(await run()).toBe(0);
  expect(await read()).toEqual({
    schemaVersion: 1, createdAt: expect.any(String), commit: hash,
    settings: { model: "example-model", ...settings, taskIds },
    tasks: Object.fromEntries(taskIds.map((id) => [id, {
      resolved: true, stopReason: "submitted", failure: null, rounds: 4,
      tokensIn: 100, tokensOut: 20, modelCalls: 2, cachedCalls: 2,
      attempts: 1, inconclusive: false,
    }])),
  });
  for (const [index, id] of taskIds.entries()) {
    expect(spawnProcess).toHaveBeenNthCalledWith(index + 1, process.execPath, [
      "packages/agent/dist/bin.js", "run", "--task", id, "--prompt", "v3",
      "--run-tests", "--tools", "direct", "--max-rounds", "15", "--no-db", "--json",
    ], root);
  }
  expect(spawnProcess).toHaveBeenLastCalledWith("git", ["rev-parse", "HEAD"], root);
  expect(stderr).toHaveBeenCalledTimes(taskIds.length);
  expect(sleep).not.toHaveBeenCalled();
});

test("retries a model error once and keeps the successful attempt", async () => {
  let failed = false;
  const { run, read, spawnProcess, sleep, stderr } = fixture(async (id) => {
    if (id === taskIds[0] && !failed) {
      failed = true;
      return {
        code: 1,
        stdout: reply(id, {
          resolved: false,
          stopReason: "llm_error",
          errorMessage: `Provider refused\n\t${apiKey} at ${baseUrl}\u0000`,
        }),
      };
    }
    return { code: 0, stdout: reply(id) };
  });
  expect(await run({ retryDelayMs: 2_000 })).toBe(0);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(2_000);
  expect(sleep.mock.invocationCallOrder[0]).toBeGreaterThan(spawnProcess.mock.invocationCallOrder[0]);
  expect(sleep.mock.invocationCallOrder[0]).toBeLessThan(spawnProcess.mock.invocationCallOrder[1]);
  expect((await read()).tasks[taskIds[0]]).toMatchObject({
    resolved: true, attempts: 2, inconclusive: false,
    errors: ["Provider refused [redacted] at [redacted]"],
  });
  expect(stderr).toHaveBeenCalledWith(`${taskIds[0]}: attempt 1 inconclusive (llm_error: Provider refused [redacted] at [redacted]); waiting 2 s before retry`);
  const outputText = await readFile(join(root, output), "utf8");
  expect(outputText).not.toContain(apiKey);
  expect(outputText).not.toContain(baseUrl);
});

test("records two causes in order and caps the final cause at 200 characters", async () => {
  const longCause = "x".repeat(500);
  let tries = 0;
  const { run, read, sleep, stderr } = fixture(async (id) => {
    if (id !== taskIds[0]) return { code: 0, stdout: reply(id) };
    return {
      code: 2,
      stdout: reply(id, {
        resolved: false,
        stopReason: "llm_error",
        errorMessage: tries++ === 0 ? "First cause" : longCause,
      }),
    };
  });
  expect(await run({ env: { LLM_MODEL: "example-model", CI_SMOKE_RETRY_DELAY_MS: "0" } })).toBe(0);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(0);
  const task = (await read()).tasks[taskIds[0]];
  expect(task).toMatchObject({ inconclusive: true, errors: ["First cause", longCause.slice(0, 200)] });
  expect(task).not.toHaveProperty("errorMessage");
  expect(stderr).toHaveBeenCalledWith(`${taskIds[0]}: inconclusive (2 attempt(s)): ${longCause.slice(0, 200)}`);
});

test("ignores errorMessage for other stop reasons and non-string causes", async () => {
  const { run, read } = fixture(async (id) => id === taskIds[0] ? {
    code: 2,
    stdout: reply(id, { resolved: false, stopReason: "llm_error", errorMessage: { text: "ignored" } }),
  } : {
    code: 0,
    stdout: reply(id, { errorMessage: "ignored" }),
  });
  expect(await run()).toBe(0);
  for (const task of Object.values((await read()).tasks)) {
    expect(task).not.toHaveProperty("errors");
    expect(task).not.toHaveProperty("errorMessage");
  }
});

test.each(["", "-1", "300001", "1.5", "abc"])("rejects retry delay %j before spawning", async (value) => {
  const { run, spawnProcess, sleep, stderr } = fixture();
  expect(await run({ env: { CI_SMOKE_RETRY_DELAY_MS: value } })).toBe(2);
  expect(stderr).toHaveBeenCalledWith("CI_SMOKE_RETRY_DELAY_MS must be an integer from 0 to 300000.");
  expect(spawnProcess).not.toHaveBeenCalled();
  expect(sleep).not.toHaveBeenCalled();
});

test("marks two infrastructure failures inconclusive and keeps ordinary failures conclusive", async () => {
  const { run, read, sleep } = fixture(async (id) => {
    if (id === taskIds[0]) return { code: 2, stdout: "" };
    return { code: 1, stdout: reply(id, { resolved: false, failure: "target_failed" }) };
  });
  expect(await run()).toBe(0);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(30_000);
  const { tasks } = await read();
  expect(tasks[taskIds[0]]).toMatchObject({ resolved: false, attempts: 2, inconclusive: true });
  expect(tasks[taskIds[1]]).toMatchObject({
    resolved: false, failure: "target_failed", attempts: 1, inconclusive: false,
  });
});

test.each(["py-004-adjacent-slots", "py-009-average-division", "py-012-stale-stock"])(
  "rejects held-out task %s before spawning anything",
  async (id) => {
    await writeTask(id, "heldout");
    await writeManifest([...taskIds, id]);
    const { run, spawnProcess, stderr } = fixture();
    expect(await run()).toBe(2);
    expect(stderr).toHaveBeenCalledWith(`Smoke task ${id} must be a dev benchmark task.`);
    expect(spawnProcess).not.toHaveBeenCalled();
  },
);

test("refuses to overwrite an existing output before spawning anything", async () => {
  const path = join(root, output);
  await writeJson(path, { existing: true });
  const { run, spawnProcess, stderr } = fixture();
  expect(await run()).toBe(2);
  expect(stderr).toHaveBeenCalledWith("Smoke output file already exists.");
  expect(spawnProcess).not.toHaveBeenCalled();
  expect(await readFile(path, "utf8")).toBe('{"existing":true}\n');
});

test("keeps secrets and extra child fields out of the output and progress", async () => {
  const { run, stderr } = fixture(async (id) => ({
    code: 0, stdout: reply(id, { extra: { apiKey, baseUrl } }),
  }));
  expect(await run()).toBe(0);
  const written = await readFile(join(root, output), "utf8");
  const progress = JSON.stringify(stderr.mock.calls);
  for (const secret of [apiKey, baseUrl]) {
    expect(written).not.toContain(secret);
    expect(progress).not.toContain(secret);
  }
  expect(written).not.toContain('"extra"');
  expect(written).not.toContain("\r");
  expect(written.endsWith("\n")).toBe(true);
});

test("prefers the environment model over the repository .env model", async () => {
  await writeFile(join(root, ".env"), "LLM_MODEL=file-model\n", "utf8");
  const { run, read } = fixture();
  expect(await run({ env: { LLM_MODEL: "env-model" } })).toBe(0);
  expect((await read()).settings.model).toBe("env-model");
});

test("reads only the model when it is unset in the environment", async () => {
  await writeFile(join(root, ".env"), `LLM_MODEL=file-model\nLLM_API_KEY=${apiKey}\n`, "utf8");
  const { run, read } = fixture();
  expect(await run({ env: {} })).toBe(0);
  expect((await read()).settings.model).toBe("file-model");
  expect(await readFile(join(root, output), "utf8")).not.toContain(apiKey);
});

test.each(["'", '"'])("handles %s quotes, whitespace, and comments in an injected env file", async (quote) => {
  const envPath = join(root, "model.env");
  await writeFile(envPath, [
    "# LLM_MODEL=ignored",
    `  LLM_MODEL = ${quote}  file#model  ${quote}  # comment`,
    "",
  ].join("\n"), "utf8");
  const { run, read } = fixture();
  expect(await run({ env: { LLM_MODEL: "" }, envPath })).toBe(0);
  expect((await read()).settings.model).toBe("file#model");
});

test("records null and warns once when the env file and model are missing", async () => {
  const { run, read, stderr } = fixture();
  expect(await run({ env: {} })).toBe(0);
  expect((await read()).settings.model).toBeNull();
  expect(stderr.mock.calls.filter(([line]) => line.startsWith("Warning"))).toEqual([
    ["Warning: the model is unknown."],
  ]);
});
