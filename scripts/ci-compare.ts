import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

interface TaskResult {
  resolved: boolean;
  stopReason: string;
  failure: string | null;
  rounds: number;
  tokensIn: number;
  tokensOut: number;
  modelCalls: number;
  cachedCalls: number;
  attempts: number;
  inconclusive: boolean;
  errors?: string[];
}

interface Results {
  commit: string | null;
  settings: Record<string, unknown>;
  tasks: Map<string, TaskResult>;
}

const usage =
  "Usage: npm run ci:compare -- --baseline <file> --new <file> [--md-out <file>] [--token-tolerance 0.25] [--round-tolerance 0.25]";
const taskIdPattern = /^[a-z0-9][a-z0-9-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isTaskId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && taskIdPattern.test(value);
}

function isSettings(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && isNullableString(value.model) &&
    typeof value.prompt === "string" && typeof value.runTests === "boolean" &&
    typeof value.tools === "string" && isCount(value.maxRounds) && value.maxRounds > 0 &&
    Array.isArray(value.taskIds) && value.taskIds.every(isTaskId);
}

function isTaskResult(value: unknown): value is TaskResult {
  return isRecord(value) && typeof value.resolved === "boolean" &&
    typeof value.stopReason === "string" && isNullableString(value.failure) &&
    isCount(value.rounds) && isCount(value.tokensIn) && isCount(value.tokensOut) &&
    isCount(value.modelCalls) && isCount(value.cachedCalls) &&
    isCount(value.attempts) && value.attempts > 0 && typeof value.inconclusive === "boolean" &&
    (value.errors === undefined || (Array.isArray(value.errors) && value.errors.length <= 2 &&
      value.errors.every((error: unknown) => typeof error === "string" && error.length <= 200)));
}

async function loadResults(
  side: "baseline" | "new",
  path: string,
  readText: (path: string) => Promise<string>,
): Promise<Results> {
  let raw: string;
  try {
    raw = await readText(path);
  } catch {
    throw new Error(`Could not read the ${side} results file.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`The ${side} results file is not valid JSON.`);
  }
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new Error(`The ${side} results must have schemaVersion 1.`);
  }
  if (!isSettings(value.settings) || !isNullableString(value.commit)) {
    throw new Error(`The ${side} results have malformed settings or commit.`);
  }
  if (!isRecord(value.tasks)) throw new Error(`The ${side} results have malformed tasks.`);
  const tasks = new Map<string, TaskResult>();
  for (const [id, task] of Object.entries(value.tasks)) {
    if (!isTaskId(id) || !isTaskResult(task)) {
      throw new Error(`The ${side} results have a malformed task entry.`);
    }
    tasks.set(id, task);
  }
  return { commit: value.commit, settings: value.settings, tasks };
}

function tolerance(value: string | undefined, flag: string): number {
  if (value === undefined) return 0.25;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive number.`);
  }
  return parsed;
}

function parseOptions(args: string[]) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        baseline: { type: "string" },
        new: { type: "string" },
        "md-out": { type: "string" },
        "token-tolerance": { type: "string" },
        "round-tolerance": { type: "string" },
      },
    }));
  } catch {
    throw new Error(`Invalid arguments. ${usage}`);
  }
  if (!values.baseline?.trim() || !values.new?.trim() || values["md-out"]?.trim() === "") {
    throw new Error(usage);
  }
  return {
    baseline: values.baseline,
    candidate: values.new,
    mdOut: values["md-out"],
    tokenTolerance: tolerance(values["token-tolerance"], "--token-tolerance"),
    roundTolerance: tolerance(values["round-tolerance"], "--round-tolerance"),
  };
}

function taskStatus(baseline?: TaskResult, candidate?: TaskResult): string {
  if (!baseline) return "new task";
  if (!candidate) return baseline.inconclusive ? "missing (baseline unreliable)" : "missing";
  if (baseline.inconclusive) return "baseline unreliable";
  if (baseline.resolved) {
    if (candidate.resolved) return "ok";
    return candidate.inconclusive ? "inconclusive" : "REGRESSION";
  }
  return candidate.resolved ? "improved" : "still failing";
}

function outcome(task: TaskResult | undefined): string {
  if (!task) return "n/a";
  const result = task.resolved ? "resolved" : "unresolved";
  return task.inconclusive ? `${result} (inconclusive)` : result;
}

function tokens(task: TaskResult): number {
  return task.tokensIn + task.tokensOut;
}

function percentChange(before: number, after: number): string {
  if (before === 0 && after !== 0) return "n/a from zero";
  const percent = before === 0 ? 0 : ((after - before) / before) * 100;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

function plain(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/[\\`*[\]<>|]/g, "\\$&");
}

function settingText(value: unknown): string {
  const json = JSON.stringify(value);
  return json === undefined ? "(absent)" : plain(json);
}

function compare(baseline: Results, candidate: Results, tokenTolerance: number, roundTolerance: number) {
  const ids = new Set([...baseline.tasks.keys(), ...candidate.tasks.keys()]);
  let regression = false;
  let inconclusive = false;
  let priorTokens = 0;
  let nextTokens = 0;
  let priorRounds = 0;
  let nextRounds = 0;
  let bothResolved = 0;
  const rows: string[] = [];
  for (const id of [...ids].sort()) {
    const prior = baseline.tasks.get(id);
    const next = candidate.tasks.get(id);
    const status = taskStatus(prior, next);
    regression ||= status === "REGRESSION";
    inconclusive ||= prior !== undefined && (!next || prior.inconclusive || next.inconclusive);

    let tokenChange = "";
    let failureChange = "";
    if (prior && next) {
      const before = tokens(prior);
      const after = tokens(next);
      priorTokens += before;
      nextTokens += after;
      tokenChange = ` (${percentChange(before, after)})`;
      if (prior.failure !== next.failure) {
        failureChange = `${plain(prior.failure ?? "none")} to ${plain(next.failure ?? "none")}`;
      }
      if (prior.resolved && next.resolved) {
        bothResolved += 1;
        priorRounds += prior.rounds;
        nextRounds += next.rounds;
      }
    }
    const rounds = `${prior?.rounds ?? "n/a"} to ${next?.rounds ?? "n/a"}`;
    const tokenCounts = `${prior ? tokens(prior) : "n/a"} to ${next ? tokens(next) : "n/a"}${tokenChange}`;
    rows.push(`| ${id} | ${outcome(prior)} | ${outcome(next)} | ${rounds} | ${tokenCounts} | ${failureChange} | ${status} |`);
  }

  const warnings: string[] = [];
  if (nextTokens - priorTokens > priorTokens * tokenTolerance) {
    warnings.push(`Total tokens rose from ${priorTokens} to ${nextTokens} (${percentChange(priorTokens, nextTokens)}) across shared tasks.`);
  }
  if (bothResolved > 0 && nextRounds - priorRounds > priorRounds * roundTolerance) {
    const count = `${bothResolved} ${bothResolved === 1 ? "task" : "tasks"}`;
    warnings.push(`Average rounds rose from ${(priorRounds / bothResolved).toFixed(2)} to ${(nextRounds / bothResolved).toFixed(2)} (${percentChange(priorRounds, nextRounds)}) across ${count} resolved in both files.`);
  }
  const keys = new Set([...Object.keys(baseline.settings), ...Object.keys(candidate.settings)]);
  for (const key of [...keys].sort()) {
    const before = Object.hasOwn(baseline.settings, key) ? baseline.settings[key] : undefined;
    const after = Object.hasOwn(candidate.settings, key) ? candidate.settings[key] : undefined;
    if (!isDeepStrictEqual(before, after)) {
      warnings.push(`Setting ${plain(key)} changed from ${settingText(before)} to ${settingText(after)}.`);
    }
  }

  const exitCode = regression ? 1 : inconclusive ? 3 : 0;
  const verdict = regression ? "FAIL regression" : inconclusive ? "INCONCLUSIVE" : "PASS";
  const resolved = (results: Results) => [...results.tasks.values()].filter((task) => task.resolved).length;
  const notes = [...candidate.tasks.keys()].sort().flatMap((id) =>
    (candidate.tasks.get(id)?.errors ?? []).map((cause) => `- ${id}: ${plain(cause)}`),
  );
  const markdown = [
    "# Smoke comparison",
    "",
    verdict,
    "",
    `Resolved in baseline ${resolved(baseline)}/${baseline.tasks.size} versus new ${resolved(candidate)}/${candidate.tasks.size}.`,
    `Commit (information only) ${plain(baseline.commit ?? "unknown")} to ${plain(candidate.commit ?? "unknown")}.`,
    "",
    "| Task | Baseline | New | Rounds (baseline to new) | Tokens (baseline to new and percent change) | Failure category (if changed) | Status |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...(warnings.length ? ["", "## Warnings", "", ...warnings.map((warning) => `- ${warning}`)] : []),
    ...(notes.length ? ["", "## Attempt notes", "", ...notes] : []),
    "",
    `Smoke test of ${candidate.tasks.size} tasks with one run each. This is a regression check, not a statistical result.`,
    "",
  ].join("\n");
  return { exitCode, markdown };
}

async function writeReport(path: string, markdown: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, markdown, { encoding: "utf8", flag: "wx" });
}

export async function main(
  args: string[],
  {
    readText = (path: string) => readFile(path, "utf8"),
    stdout = (text: string) => process.stdout.write(text),
    stderr = (line: string) => process.stderr.write(`${line}\n`),
  }: {
    readText?: (path: string) => Promise<string>;
    stdout?: (text: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  try {
    const options = parseOptions(args);
    const baseline = await loadResults("baseline", options.baseline, readText);
    const candidate = await loadResults("new", options.candidate, readText);
    const { exitCode, markdown } = compare(baseline, candidate, options.tokenTolerance, options.roundTolerance);
    if (options.mdOut !== undefined) {
      try {
        await writeReport(options.mdOut, markdown);
      } catch (error) {
        stderr((error as NodeJS.ErrnoException).code === "EEXIST"
          ? "Markdown output file already exists."
          : "Could not write the Markdown output file.");
        return 2;
      }
    }
    stdout(markdown);
    return exitCode;
  } catch (error) {
    stderr(error instanceof Error ? error.message : "Could not compare smoke results.");
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
