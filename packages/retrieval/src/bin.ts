import { loadEnvFile } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { EmbeddingError, embedTexts } from "./embed.js";
import { indexCorpus, IndexError } from "./index.js";
import { naiveChunker } from "./naive.js";

const defaultBench = fileURLToPath(
  new URL("../../../bench/tasks/", import.meta.url),
);
const usage =
  "Usage: retrieval index (--root <dir> | --bench) --chunker naive|ast --corpus <name> [--dry-run]";

class UsageError extends Error {}

function parseCommand(args: string[]) {
  if (args[0] !== "index") throw new UsageError("Expected the index command.");
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      root: { type: "string" },
      bench: { type: "boolean" },
      chunker: { type: "string" },
      corpus: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (values.chunker === "ast")
    throw new UsageError("The ast chunker is not implemented yet.");
  if (values.chunker !== "naive")
    throw new UsageError("Choose naive as the chunker.");
  if (
    Boolean(values.bench) === (values.root !== undefined) ||
    (values.root !== undefined && !values.root.trim())
  )
    throw new UsageError("Choose exactly one of --root or --bench.");
  if (!values.corpus?.trim())
    throw new UsageError("Provide a corpus name with --corpus.");
  return {
    ...values,
    corpus: values.corpus,
    dryRun: values["dry-run"] ?? false,
  };
}

interface CliDeps {
  env?: NodeJS.ProcessEnv;
  index?: typeof indexCorpus;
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
    stderr("Set DATABASE_URL to index chunks in Postgres.");
    return 2;
  }
  let pool: pg.Pool | undefined;
  let code = 0;
  try {
    pool = command.dryRun
      ? undefined
      : new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
    pool?.on("error", () => {});
    const result = await index({
      root: command.bench ? benchRoot : (command.root ?? ""),
      corpus: command.corpus,
      chunker: naiveChunker(),
      benchmark: command.bench ?? false,
      dryRun: command.dryRun,
      db: pool,
      embed: command.dryRun ? undefined : embedTexts,
      stdout: (line) => stdout(redact(line)),
    });
    if (!command.dryRun)
      stdout(`Indexed ${result.chunks} chunks from ${result.repos} repos.`);
  } catch (error) {
    stderr(
      error instanceof IndexError || error instanceof EmbeddingError
        ? redact(error.message)
        : "Could not index the corpus. Check the source directory, embedding model, and retrieval schema.",
    );
    code = 1;
  } finally {
    try {
      await pool?.end();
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
