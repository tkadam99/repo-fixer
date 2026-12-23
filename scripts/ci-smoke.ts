import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

type SpawnProcess = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<{ code: number | null; stdout: string }>;

const usage = "Usage: npm run ci:smoke -- --out <file>";
const stopReasons = new Set([
  "submitted",
  "no_tool_calls",
  "round_limit",
  "tool_errors",
  "llm_error",
  "error",
]);
const failures = new Set([
  "patch_failed",
  "target_failed",
  "suite_failed",
  "timeout",
  "no_tests",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readManifest(root: string) {
  const path = join(root, "bench", "smoke.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("Could not read bench/smoke.json.");
  }
  if (!isRecord(manifest) || manifest.schemaVersion !== 1 ||
      !Array.isArray(manifest.taskIds) || manifest.taskIds.length === 0 ||
      !isRecord(manifest.settings)) {
    throw new Error("Invalid bench/smoke.json manifest.");
  }
  const { prompt, runTests, tools, maxRounds } = manifest.settings;
  if ((prompt !== "v1" && prompt !== "v2" && prompt !== "v3") ||
      typeof runTests !== "boolean" || (tools !== "direct" && tools !== "mcp") ||
      !isCount(maxRounds) || maxRounds === 0) {
    throw new Error("Invalid bench/smoke.json settings.");
  }
  const taskIds: string[] = [];
  const ids: unknown[] = manifest.taskIds;
  for (const id of ids) {
    if (typeof id !== "string" || id.trim() !== id ||
        !/^[a-z0-9][a-z0-9-]*$/.test(id) || taskIds.includes(id)) {
      throw new Error("Invalid or duplicate task ID in bench/smoke.json.");
    }
    taskIds.push(id);
  }
  for (const id of taskIds) {
    let spec: unknown;
    try {
      spec = JSON.parse(await readFile(join(root, "bench", "tasks", id, "task.json"), "utf8"));
    } catch {
      throw new Error(`Could not read task metadata for ${id}.`);
    }
    if (!isRecord(spec) || spec.id !== id || spec.split !== "dev") {
      throw new Error(`Smoke task ${id} must be a dev benchmark task.`);
    }
  }
  return { prompt, runTests, tools, maxRounds, taskIds };
}

const runProcess: SpawnProcess = (command, args, cwd) =>
  new Promise((fulfill, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => fulfill({ code, stdout }));
  });

const missingSummary = {
  resolved: false, stopReason: "error", failure: null as string | null,
  rounds: 0, tokensIn: 0, tokensOut: 0, modelCalls: 0, cachedCalls: 0,
};

function sanitizeCause(text: string, env: NodeJS.ProcessEnv): string {
  const clean = (value: string) => value
    .replace(/\p{Cc}/gu, (character) => (/\s/u.test(character) ? " " : ""))
    .replace(/\s+/g, " ");
  const secrets = [env.LLM_API_KEY ?? "", env.LLM_BASE_URL ?? ""]
    .map(clean)
    .filter((secret) => secret.trim())
    .sort((left, right) => right.length - left.length);
  let cause = clean(text);
  for (const secret of secrets) cause = cause.replaceAll(secret, "[redacted]");
  return cause.trim().slice(0, 200);
}

function parseSummary(
  stdout: string,
  id: string,
  env: NodeJS.ProcessEnv,
): (typeof missingSummary & { errorMessage?: string }) | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.taskId !== id) return undefined;
  const { resolved, stopReason, failure, rounds, tokensIn, tokensOut, modelCalls, cachedCalls } = value;
  if (typeof resolved !== "boolean" || typeof stopReason !== "string" || !stopReasons.has(stopReason) ||
      (failure !== null && (typeof failure !== "string" || !failures.has(failure))) ||
      !isCount(rounds) || !isCount(tokensIn) || !isCount(tokensOut) ||
      !isCount(modelCalls) || !isCount(cachedCalls)) return undefined;
  const errorMessage = stopReason === "llm_error" && typeof value.errorMessage === "string"
    ? sanitizeCause(value.errorMessage, env)
    : "";
  return {
    resolved, stopReason, failure, rounds, tokensIn, tokensOut, modelCalls, cachedCalls,
    ...(errorMessage && { errorMessage }),
  };
}

async function outputExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readModel(env: NodeJS.ProcessEnv, envPath: string): Promise<string | null> {
  const configured = env.LLM_MODEL?.trim();
  if (configured) return configured;

  let contents: string;
  try {
    contents = await readFile(envPath, "utf8");
  } catch {
    return null;
  }

  const modelLine = /^[ \t]*(?:export[ \t]+)?LLM_MODEL[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#'"\r\n]*))[ \t]*(?:#[^\r\n]*)?\r?$/gm;
  let model: string | null = null;
  for (const [, doubleQuoted, singleQuoted, unquoted] of contents.matchAll(modelLine)) {
    model = (doubleQuoted ?? singleQuoted ?? unquoted).trim() || null;
  }
  return model;
}

type TaskResult = typeof missingSummary & {
  attempts: number;
  inconclusive: boolean;
  errors?: string[];
};

export async function main(
  args: string[],
  {
    root = process.cwd(),
    spawnProcess = runProcess,
    env = process.env,
    envPath = join(root, ".env"),
    retryDelayMs,
    sleep = delay,
    stderr = (line: string) => process.stderr.write(`${line}\n`),
  }: {
    root?: string;
    spawnProcess?: SpawnProcess;
    env?: NodeJS.ProcessEnv;
    envPath?: string;
    retryDelayMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  let output: string;
  try {
    const { values } = parseArgs({ args, options: { out: { type: "string" } } });
    if (!values.out?.trim()) throw new Error(usage);
    output = resolve(root, values.out);
  } catch {
    stderr(usage);
    return 2;
  }

  const configuredDelay = env.CI_SMOKE_RETRY_DELAY_MS;
  const envDelay = configuredDelay === undefined ? 30_000 : Number(configuredDelay);
  if ((configuredDelay !== undefined && !/^\d+$/.test(configuredDelay.trim())) ||
      !isCount(envDelay) || envDelay > 300_000) {
    stderr("CI_SMOKE_RETRY_DELAY_MS must be an integer from 0 to 300000.");
    return 2;
  }
  const waitMs = retryDelayMs ?? envDelay;
  if (!isCount(waitMs) || waitMs > 300_000) {
    stderr("Retry delay must be an integer from 0 to 300000 milliseconds.");
    return 2;
  }

  let settings: Awaited<ReturnType<typeof readManifest>>;
  try {
    settings = await readManifest(root);
  } catch (error) {
    stderr(error instanceof Error ? error.message : "Could not validate the smoke manifest.");
    return 2;
  }
  try {
    if (await outputExists(output)) {
      stderr("Smoke output file already exists.");
      return 2;
    }
  } catch {
    stderr("Could not check the smoke output path.");
    return 2;
  }

  const { prompt, runTests, tools, maxRounds, taskIds } = settings;
  const tasks: Record<string, TaskResult> = Object.create(null);
  for (const id of taskIds) {
    const agentArgs = [
      "packages/agent/dist/bin.js", "run", "--task", id, "--prompt", prompt,
      ...(runTests ? ["--run-tests"] : []),
      "--tools", tools, "--max-rounds", String(maxRounds), "--no-db", "--json",
    ];
    async function attempt() {
      const child = await spawnProcess(process.execPath, agentArgs, root).catch(
        () => undefined,
      );
      const summary = child && parseSummary(child.stdout, id, env);
      const inconclusive =
        !summary ||
        (child?.code !== 0 && child?.code !== 1) ||
        summary.stopReason === "llm_error";
      const { errorMessage, ...result } = summary ?? { ...missingSummary, errorMessage: undefined };
      return { result: { ...result, inconclusive }, errorMessage };
    }
    const first = await attempt();
    const attempts = [first];
    if (first.result.inconclusive) {
      const cause = first.errorMessage ? `: ${first.errorMessage}` : "";
      stderr(`${id}: attempt 1 inconclusive (${first.result.stopReason}${cause}); waiting ${waitMs / 1_000} s before retry`);
      await sleep(waitMs);
      attempts.push(await attempt());
    }
    const final = attempts[attempts.length - 1];
    const errors = attempts.flatMap(({ errorMessage }) => errorMessage ? [errorMessage] : []);
    tasks[id] = {
      ...final.result,
      attempts: attempts.length,
      ...(errors.length > 0 && { errors }),
    };
    const status = final.result.inconclusive ? "inconclusive" : final.result.resolved ? "resolved" : "unresolved";
    const cause = final.result.inconclusive && final.errorMessage ? `: ${final.errorMessage}` : "";
    stderr(`${id}: ${status} (${attempts.length} attempt(s))${cause}`);
  }

  const git = await spawnProcess("git", ["rev-parse", "HEAD"], root).catch(() => undefined);
  const hash = git?.stdout.trim();
  const commit = git?.code === 0 && hash && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash) ? hash : null;
  const model = await readModel(env, envPath);
  const safeModel = [env.LLM_API_KEY, env.LLM_BASE_URL].some(
    (secret) => secret && model?.includes(secret),
  ) ? null : model;
  if (safeModel === null) stderr("Warning: the model is unknown.");
  try {
    await mkdir(dirname(output), { recursive: true });
    const results = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      commit,
      settings: { model: safeModel, ...settings },
      tasks,
    };
    await writeFile(output, JSON.stringify(results, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
    return 0;
  } catch (error) {
    stderr((error as NodeJS.ErrnoException).code === "EEXIST"
      ? "Smoke output file already exists."
      : "Could not write the smoke output file.");
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
