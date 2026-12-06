import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkedVector, EMBEDDING_MODEL } from "./embed.js";
import { walkSourceFiles } from "./files.js";
import type { Chunk, Chunker } from "./types.js";

export type { Chunk, Chunker, SourceFile } from "./types.js";
export { EMBEDDING_DIMS, EMBEDDING_MODEL, embedTexts } from "./embed.js";
export { walkSourceFiles } from "./files.js";
export { naiveChunker } from "./naive.js";
export { astChunker } from "./ast.js";
export { openRepoRetrieval } from "./session.js";
export type { RepoRetrievalOptions, RepoRetriever } from "./session.js";

export interface IndexClient {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  release(discard?: boolean): void;
}

export interface IndexDatabase {
  connect(): Promise<IndexClient>;
}

export interface IndexOptions {
  root: string;
  corpus: string;
  chunker: Chunker;
  benchmark?: boolean;
  extraRoots?: readonly string[];
  embed?: (texts: string[]) => Promise<number[][]>;
  db?: IndexDatabase;
  dryRun?: boolean;
  batchSize?: number;
  stdout?: (line: string) => void;
}

export class IndexError extends Error {}

function inside(root: string, directory: string): boolean {
  const path = relative(root, directory);
  return (
    path === "" ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep))
  );
}

export function vectorString(vector: unknown): string {
  return "[" + checkedVector(vector).join(",") + "]";
}

async function insertBatch(
  client: IndexClient,
  corpus: string,
  chunker: Chunker["name"],
  chunks: Chunk[],
  vectors: number[][],
) {
  if (vectors.length !== chunks.length)
    throw new IndexError("Expected one embedding per chunk.");
  const values: unknown[] = [];
  const rows = chunks.map((chunk, index) => {
    const start = values.length;
    values.push(
      corpus,
      chunk.repo,
      chunk.path,
      chunker,
      chunk.kind,
      chunk.symbol ?? null,
      chunk.startLine,
      chunk.endLine,
      chunk.text,
      vectorString(vectors[index]),
      EMBEDDING_MODEL,
    );
    const params = values
      .slice(start)
      .map((_, index) => "$" + (start + index + 1));
    params[9] += "::vector";
    return "(" + params.join(", ") + ")";
  });
  await client.query(
    `INSERT INTO public.code_chunks
       (corpus, repo, path, chunker, kind, symbol, start_line, end_line, content, embedding, model)
     VALUES ${rows.join(", ")}`,
    values,
  );
}

export async function indexCorpus({
  root,
  corpus,
  chunker,
  benchmark = false,
  extraRoots = [],
  embed,
  db,
  dryRun = false,
  batchSize = 16,
  stdout = (line) => {
    process.stdout.write(line + "\n");
  },
}: IndexOptions): Promise<{ repos: number; chunks: number }> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5_000)
    throw new IndexError("Index batch size must be an integer from 1 to 5000.");
  if (!corpus.trim()) throw new IndexError("Provide a corpus name.");
  if (extraRoots.length && !benchmark)
    throw new IndexError("Use extra roots with benchmark indexing.");
  if (!(await lstat(root)).isDirectory())
    throw new IndexError("Expected a corpus directory.");
  if (extraRoots.length) {
    const actualBench = await realpath(root);
    for (const extra of extraRoots) {
      if (
        inside(resolve(root), resolve(extra)) ||
        inside(actualBench, await realpath(extra))
      )
        throw new IndexError("Extra roots must be outside bench/tasks.");
      if (!(await lstat(extra)).isDirectory())
        throw new IndexError("Expected an extra root directory.");
    }
  }
  const repos = new Map<
    string,
    { directory: string; group: "benchmark" | "extra" }
  >();
  for (const [i, directory] of [root, ...extraRoots].entries()) {
    const isBenchmark = i === 0 && benchmark;
    const entries = await readdir(directory, { withFileTypes: true });
    const ids = entries
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .sort();
    for (const id of ids) {
      if (repos.has(id))
        throw new IndexError(`Duplicate repo ID across index roots: ${id}.`);
      repos.set(id, {
        directory: isBenchmark ? join(directory, id, "repo") : join(directory, id),
        group: isBenchmark ? "benchmark" : "extra",
      });
    }
  }
  const chunks: Chunk[] = [];
  const totals = {
    benchmark: { repos: 0, chunks: 0 },
    extra: { repos: 0, chunks: 0 },
  };

  for (const [repo, { directory, group }] of repos) {
    const files = await walkSourceFiles(directory);
    const repoChunks = files.flatMap((file) =>
      chunker.chunk({ ...file, repo }),
    );
    for (const chunk of repoChunks) chunks.push(chunk);
    if (dryRun) {
      totals[group].repos++;
      totals[group].chunks += repoChunks.length;
      let total = 0;
      let max = 0;
      const kinds = new Map<string, number>();
      for (const chunk of repoChunks) {
        const length = Array.from(chunk.text).length;
        total += length;
        max = Math.max(max, length);
        if (chunker.name === "ast")
          kinds.set(chunk.kind, (kinds.get(chunk.kind) ?? 0) + 1);
      }
      const average = repoChunks.length ? total / repoChunks.length : 0;
      stdout(
        `${JSON.stringify(repo)}${extraRoots.length ? ` (${group})` : ""}: ${repoChunks.length} chunks, average ${average.toFixed(1)} chars, max ${max} chars`,
      );
      if (chunker.name === "ast") {
        const names = new Set([
          "function",
          "method",
          "class",
          "module",
          "window",
          ...kinds.keys(),
        ]);
        stdout(
          [...names]
            .map((kind) => `${kind} ${kinds.get(kind) ?? 0}`)
            .join(", "),
        );
      }
    }
  }

  const stats = { repos: repos.size, chunks: chunks.length };
  if (dryRun) {
    if (extraRoots.length) {
      for (const [group, { repos, chunks }] of Object.entries(totals))
        stdout(`${group} total: ${repos} repos, ${chunks} chunks`);
    }
    return stats;
  }
  if (!db || !embed)
    throw new IndexError("Indexing requires a database and an embedder.");
  const keys = new Set<string>();
  for (const { repo, path, startLine, endLine } of chunks) {
    const key = JSON.stringify([repo, path, startLine, endLine]);
    if (keys.has(key))
      throw new IndexError(
        "The current schema cannot store multiple chunks with the same file and line range.",
      );
    keys.add(key);
  }

  const client = await db.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))",
      [corpus, chunker.name],
    );
    await client.query(
      "DELETE FROM public.code_chunks WHERE corpus = $1 AND chunker = $2",
      [corpus, chunker.name],
    );
    for (let offset = 0; offset < chunks.length; offset += batchSize) {
      const batch = chunks.slice(offset, offset + batchSize);
      await insertBatch(
        client,
        corpus,
        chunker.name,
        batch,
        await embed(batch.map((chunk) => chunk.text)),
      );
    }
    await client.query("COMMIT");
    return stats;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
