import { loadEnvFile } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import type { QueryResultRow } from "pg";
import { AstError, astChunker } from "./ast.js";
import { EmbeddingError, embedTexts } from "./embed.js";
import {
  DEFAULT_RANKERS,
  evaluateCorpus,
  evaluationOutputPath,
  formatEvaluation,
  writeEvaluationJson,
} from "./eval.js";
import { indexCorpus, IndexError } from "./index.js";
import type { IndexDatabase } from "./index.js";
import { naiveChunker } from "./naive.js";
import { formatSearchHit, searchChunks } from "./search.js";
import type { SearchDatabase } from "./search.js";
import type { Chunker } from "./types.js";

const defaultBench = fileURLToPath(
  new URL("../../../bench/tasks/", import.meta.url),
);
const usage = [
  "Usage: retrieval index (--root <dir> | --bench [--extra-root <dir>]...) --chunker naive|ast --corpus <name> [--dry-run]",
  '       retrieval search --corpus <name> --chunker naive|ast --query "<text>" [--k 5] [--repo <id>]',
  "       retrieval eval --corpus <name> [--chunkers naive,ast] [--rankers embedding,bm25] [--ks 1,3,5] [--json <path>]",
].join("\n");

class UsageError extends Error {}

function isChunker(value: string): value is Chunker["name"] {
  return value === "naive" || value === "ast";
}

function parseCommand(args: string[]) {
  const [command, ...flags] = args;
  if (command !== "index" && command !== "search" && command !== "eval")
    throw new UsageError("Expected the index, search, or eval command.");
  const shared = {
    corpus: { type: "string" },
  } as const;
  const index = {
    chunker: { type: "string" },
    root: { type: "string" },
    "extra-root": { type: "string", multiple: true },
    bench: { type: "boolean" },
    "dry-run": { type: "boolean" },
  } as const;
  const search = {
    chunker: { type: "string" },
    query: { type: "string" },
    k: { type: "string" },
    repo: { type: "string" },
  } as const;
  const evaluation = {
    chunkers: { type: "string" },
    rankers: { type: "string", multiple: true },
    ks: { type: "string" },
    json: { type: "string" },
  } as const;
  const { values } = parseArgs({
    args: flags,
    options: { ...shared, ...index, ...search, ...evaluation },
  });
  const own = { index, search, eval: evaluation }[command];
  if (
    Object.keys(values).some(
      (flag) => !Object.hasOwn(shared, flag) && !Object.hasOwn(own, flag),
    )
  )
    throw new UsageError("Invalid retrieval options.");
  if (!values.corpus?.trim())
    throw new UsageError("Provide a corpus name with --corpus.");
  const { corpus, chunker } = values;
  if (command === "eval") {
    const names = (values.chunkers ?? "naive,ast")
      .split(",")
      .map((value) => value.trim());
    if (!names.every(isChunker))
      throw new UsageError("--chunkers must contain only naive or ast.");
    if (values.rankers && values.rankers.length !== 1)
      throw new UsageError("--rankers can only be specified once.");
    const rankers = (values.rankers?.[0] ?? DEFAULT_RANKERS.join(","))
      .split(",")
      .map((value) => value.trim());
    if (
      !rankers.every(
        (value): value is (typeof DEFAULT_RANKERS)[number] =>
          value === "embedding" || value === "bm25",
      ) ||
      new Set(rankers).size !== rankers.length
    )
      throw new UsageError(
        "--rankers must list embedding or bm25 without duplicates.",
      );
    const ranks = (values.ks ?? "1,3,5")
      .split(",")
      .map((value) => value.trim());
    const ks = ranks.map(Number);
    if (
      ranks.some((rank) => !rank || /[^0-9]/.test(rank)) ||
      ks.some((k) => k < 1 || k > 20)
    )
      throw new UsageError("--ks must contain integers from 1 to 20.");
    if (values.json !== undefined && !values.json.trim())
      throw new UsageError("--json requires a non-empty output path.");
    return {
      command,
      corpus,
      chunkers: [...new Set(names)],
      rankers,
      ks: [...new Set(ks)],
      json: values.json,
      dryRun: false,
    } as const;
  }
  if (chunker === undefined || !isChunker(chunker))
    throw new UsageError("Choose naive or ast as the chunker.");
  if (command === "search") {
    const query = values.query?.trim();
    if (!query || Array.from(values.query ?? "").length > 2000)
      throw new UsageError("Provide a query of 1 to 2000 characters.");
    const rawK = values.k ?? "5";
    const k = Number(rawK);
    if (!rawK || /[^0-9]/.test(rawK) || k < 1 || k > 20)
      throw new UsageError("--k must be an integer from 1 to 20.");
    if (values.repo !== undefined && !values.repo.trim())
      throw new UsageError("--repo must be a non-empty repository ID.");
    return {
      command,
      corpus,
      chunker,
      query,
      k,
      repo: values.repo,
      dryRun: false,
    } as const;
  }
  if (
    Boolean(values.bench) === (values.root !== undefined) ||
    (values.root !== undefined && !values.root.trim())
  )
    throw new UsageError("Choose exactly one of --root or --bench.");
  const extraRoots = values["extra-root"] ?? [];
  if (extraRoots.length && !values.bench)
    throw new UsageError("--extra-root requires --bench.");
  if (extraRoots.some((root) => !root.trim()))
    throw new UsageError("--extra-root requires a non-empty directory.");
  return {
    command,
    corpus,
    chunker,
    root: values.root,
    bench: values.bench ?? false,
    extraRoots,
    dryRun: values["dry-run"] ?? false,
  } as const;
}

interface CliDatabase extends IndexDatabase, SearchDatabase {
  close(): Promise<void>;
}

function createDatabase(connectionString: string): CliDatabase {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", () => {});
  return {
    connect: () => pool.connect(),
    query<Row extends QueryResultRow>(sql: string, values: unknown[]) {
      return pool.query<Row>(sql, values);
    },
    close: () => pool.end(),
  };
}

interface CliDeps {
  env?: NodeJS.ProcessEnv;
  index?: typeof indexCorpus;
  initAst?: typeof astChunker;
  embed?: typeof embedTexts;
  makeDatabase?: (connectionString: string) => CliDatabase;
  benchRoot?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function redactor(env: NodeJS.ProcessEnv) {
  const url = env.DATABASE_URL;
  const secrets = [url, env.LLM_API_KEY, env.GITHUB_TOKEN];
  if (url) {
    try {
      const { password } = new URL(url);
      secrets.push(password, decodeURIComponent(password));
    } catch {
      // Redact the full configured value even when it is not a valid URL.
    }
  }
  const values = secrets
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => b.length - a.length);
  return (text: string) =>
    values
      .reduce((line, secret) => line.replaceAll(secret, "[redacted]"), text)
      .replace(/postgres(?:ql)?:\/\/[^\s"'<>]*/gi, "[redacted]");
}

export async function main(
  args: string[],
  {
    env = process.env,
    index = indexCorpus,
    initAst = astChunker,
    embed = embedTexts,
    makeDatabase = createDatabase,
    benchRoot = defaultBench,
    stdout = (line) => {
      process.stdout.write(line + "\n");
    },
    stderr = (line) => {
      process.stderr.write(line + "\n");
    },
  }: CliDeps = {},
): Promise<number> {
  let command: ReturnType<typeof parseCommand>;
  try {
    command = parseCommand(args);
  } catch (error) {
    stderr(
      error instanceof UsageError
        ? error.message
        : "Invalid retrieval options.",
    );
    stderr(usage);
    return 2;
  }

  const redact = redactor(env);
  const connectionString = env.DATABASE_URL;
  if (!command.dryRun && !connectionString?.trim()) {
    stderr(
      {
        search: "Set DATABASE_URL to search chunks in Postgres.",
        index: "Set DATABASE_URL to index chunks in Postgres.",
        eval: "Set DATABASE_URL to evaluate chunks in Postgres.",
      }[command.command],
    );
    return 2;
  }
  let db: CliDatabase | undefined;
  let code = 0;
  try {
    const jsonPath =
      command.command === "eval" && command.json
        ? await evaluationOutputPath(command.json, benchRoot)
        : undefined;
    if (!command.dryRun && connectionString)
      db = makeDatabase(connectionString);
    if (command.command === "eval") {
      if (!db) throw new IndexError("Evaluation requires a database.");
      const report = await evaluateCorpus({
        ...command,
        root: benchRoot,
        db,
        embed,
      });
      if (jsonPath) await writeEvaluationJson(jsonPath, report, redact);
      for (const line of formatEvaluation(report)) stdout(redact(line));
    } else if (command.command === "search") {
      if (!db) throw new IndexError("Search requires a database.");
      const hits = await searchChunks({ ...command, db, embed });
      hits.forEach((hit, i) => stdout(redact(formatSearchHit(hit, i + 1))));
    } else {
      const result = await index({
        root: command.bench ? benchRoot : (command.root ?? ""),
        corpus: command.corpus,
        chunker: command.chunker === "ast" ? await initAst() : naiveChunker(),
        benchmark: command.bench,
        extraRoots: command.extraRoots,
        dryRun: command.dryRun,
        db,
        embed: command.dryRun ? undefined : embed,
        stdout: (line) => stdout(redact(line)),
      });
      if (!command.dryRun)
        stdout(`Indexed ${result.chunks} chunks from ${result.repos} repos.`);
    }
  } catch (error) {
    stderr(
      error instanceof IndexError ||
        error instanceof EmbeddingError ||
        error instanceof AstError
        ? redact(error.message)
        : {
            search:
              "Could not search the corpus. Check the embedding model and retrieval schema.",
            index:
              "Could not index the corpus. Check the source directory, embedding model, and retrieval schema.",
            eval: "Could not evaluate the corpus. Check the benchmark directory, embedding model, and retrieval schema.",
          }[command.command],
    );
    code = 1;
  } finally {
    try {
      await db?.close();
    } catch {
      stderr("Could not close the retrieval database connection.");
      code = 1;
    }
  }
  return code;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    loadEnvFile(fileURLToPath(new URL("../../../.env", import.meta.url)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write("Could not load .env.\n");
      process.exitCode = 2;
    }
  }
  if (process.exitCode !== 2)
    process.exitCode = await main(process.argv.slice(2));
}
