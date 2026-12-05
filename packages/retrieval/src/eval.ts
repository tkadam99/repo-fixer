import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { createBm25 } from "./bm25.js";
import type { Bm25Hit, KeywordChunk } from "./bm25.js";
import { EMBEDDING_MODEL } from "./embed.js";
import { overlaps, parseGold } from "./gold.js";
import type { Gold } from "./gold.js";
import { IndexError, vectorString } from "./index.js";
import { DEFAULT_OVERLAP_CHARS, DEFAULT_WINDOW_CHARS } from "./naive.js";
import type { SearchDatabase, SearchHit } from "./search.js";
import type { Chunker } from "./types.js";

const maxQueryChars = 2_000;
const rankedLimit = 50;
const scopes = ["within-repo", "all-repos"] as const;
const filters = ["all-files", "source-only"] as const;
export const DEFAULT_RANKERS = ["embedding", "bm25"] as const;

type Split = "dev" | "heldout";
type Scope = (typeof scopes)[number];
type FileFilter = (typeof filters)[number];
type ChunkerName = Chunker["name"];
type Ranker = (typeof DEFAULT_RANKERS)[number];
type RankedHit = SearchHit | Bm25Hit;

interface EvaluationTask {
  id: string;
  split: Split;
  query: string;
  truncated: boolean;
  gold: Gold;
}

export async function loadEvaluationTasks(
  root: string,
): Promise<EvaluationTask[]> {
  const ids = (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .sort();
  if (!ids.length) throw new IndexError("No benchmark task folders found.");
  return Promise.all(
    ids.map(async (id): Promise<EvaluationTask> => {
      const folder = join(root, id);
      const [manifest, issue, patch] = await Promise.all(
        ["task.json", "issue.md", "reference.patch"].map((name) =>
          readFile(join(folder, name), "utf8").catch(() => {
            throw new IndexError(
              `Benchmark task ${id} is missing or cannot read ${name}.`,
            );
          }),
        ),
      );
      let task: unknown;
      try {
        task = JSON.parse(manifest);
      } catch {
        throw new IndexError(`Benchmark task ${id} has invalid task.json.`);
      }
      if (
        !task ||
        typeof task !== "object" ||
        !("id" in task) ||
        task.id !== id
      )
        throw new IndexError(
          `Benchmark task ${id} must have a matching id in task.json.`,
        );
      if (
        !("split" in task) ||
        (task.split !== "dev" && task.split !== "heldout")
      )
        throw new IndexError(
          `Benchmark task ${id} must have split dev or heldout in task.json.`,
        );
      // The agent inserts the trimmed issue body after its prompt metadata.
      const chars = Array.from(issue.trim());
      if (!chars.length)
        throw new IndexError(`Benchmark task ${id} has an empty issue.md.`);
      return {
        id,
        split: task.split,
        query: chars.slice(0, maxQueryChars).join(""),
        truncated: chars.length > maxQueryChars,
        gold: parseGold(patch),
      };
    }),
  );
}

function matchesFile(task: EvaluationTask, hit: RankedHit): boolean {
  return hit.repo === task.id && task.gold.has(hit.path);
}

function matchesLines(task: EvaluationTask, hit: RankedHit): boolean {
  return (
    hit.repo === task.id &&
    (task.gold
      .get(hit.path)
      ?.some((range) =>
        overlaps(range, { start: hit.start_line, end: hit.end_line }),
      ) ??
      false)
  );
}

export function scoreRanking(
  task: EvaluationTask,
  ranked: RankedHit[],
  filter: FileFilter,
  ks: readonly number[],
  missingGoldFiles: string[] = [],
  ranker: Ranker = "embedding",
  benchmarkRepos: ReadonlySet<string> = new Set([task.id]),
) {
  const candidates =
    filter === "all-files"
      ? ranked
      : ranked.filter(({ path }) => !path.split("/").includes("tests"));
  const firstLineHit = candidates.findIndex((hit) => matchesLines(task, hit));
  const firstFileHit = candidates.findIndex((hit) => matchesFile(task, hit));
  const firstHit = missingGoldFiles.length ? -1 : firstLineHit;
  const top = candidates[0];
  const first = candidates[firstHit];
  return {
    firstHitRank: firstHit === -1 ? null : firstHit + 1,
    firstHitDistance:
      ranker === "embedding" && first && "distance" in first ? first.distance : null,
    ...(ranker === "bm25" && {
      firstHitScore: first && "score" in first ? first.score : null,
    }),
    top: top
      ? {
          repo: top.repo,
          path: top.path,
          symbol: top.symbol,
          startLine: top.start_line,
          endLine: top.end_line,
        }
      : null,
    missingGoldFiles,
    atK: ks.map((k) => {
      const hits = candidates.slice(0, k);
      const foundFiles = new Set<string>();
      let ownRepoChunks = 0;
      let otherBenchmarkChunks = 0;
      let distractorChunks = 0;
      for (const hit of hits) {
        if (hit.repo === task.id) {
          ownRepoChunks++;
          if (task.gold.has(hit.path)) foundFiles.add(hit.path);
        } else if (benchmarkRepos.has(hit.repo)) {
          otherBenchmarkChunks++;
        } else {
          distractorChunks++;
        }
      }
      return {
        k,
        hit: firstHit !== -1 && firstHit < k,
        fileHit:
          missingGoldFiles.length === 0 &&
          firstFileHit !== -1 &&
          firstFileHit < k,
        characters: hits.reduce(
          (count, hit) => count + Array.from(hit.content).length,
          0,
        ),
        fileRecall: task.gold.size ? foundFiles.size / task.gold.size : 0,
        lineReciprocalRank:
          firstLineHit !== -1 && firstLineHit < k ? 1 / (firstLineHit + 1) : 0,
        fileReciprocalRank:
          firstFileHit !== -1 && firstFileHit < k ? 1 / (firstFileHit + 1) : 0,
        ownRepoChunks,
        otherBenchmarkChunks,
        distractorChunks,
      };
    }),
  };
}

interface Detail extends ReturnType<typeof scoreRanking> {
  taskId: string;
  split: Split;
  chunker: ChunkerName;
  ranker: Ranker;
  scope: Scope;
  filter: FileFilter;
}

interface EvaluationOptions {
  root: string;
  corpus: string;
  chunkers: readonly ChunkerName[];
  rankers?: readonly Ranker[];
  ks: readonly number[];
  embed: (texts: string[]) => Promise<number[][]>;
  db: SearchDatabase;
  now?: () => Date;
}

interface InventoryRow {
  chunker: ChunkerName;
  repo: string;
  path: string;
  chunks: number;
}

function summarize(
  details: Detail[],
  chunkers: readonly ChunkerName[],
  rankers: readonly Ranker[],
  ks: readonly number[],
) {
  const summary = [];
  const variants = chunkers.flatMap((chunker) =>
    rankers.map((ranker) => ({ chunker, ranker })),
  );
  for (const split of ["dev", "heldout", "all"] as const) {
    for (const { chunker, ranker } of variants) {
      for (const scope of scopes) {
        for (const filter of filters) {
          const rows = details.filter(
            (detail) =>
              (split === "all" || detail.split === split) &&
              detail.chunker === chunker &&
              detail.ranker === ranker &&
              detail.scope === scope &&
              detail.filter === filter,
          );
          for (const [index, k] of ks.entries()) {
            const n = rows.length;
            const hit = rows.filter((row) => row.atK[index].hit).length;
            const fileHit = rows.filter((row) => row.atK[index].fileHit).length;
            const chars = rows.reduce(
              (total, row) => total + row.atK[index].characters,
              0,
            );
            const mean = (
              field: "fileRecall" | "lineReciprocalRank" | "fileReciprocalRank",
            ) =>
              n ? rows.reduce((total, row) => total + row.atK[index][field], 0) / n : null;
            summary.push({
              split,
              chunker,
              ranker,
              scope,
              filter,
              k,
              n,
              hit,
              fileHit,
              hitPercent: n ? (100 * hit) / n : null,
              fileHitPercent: n ? (100 * fileHit) / n : null,
              meanCharacters: n ? chars / n : null,
              fileRecall: mean("fileRecall"),
              lineMrr: mean("lineReciprocalRank"),
              fileMrr: mean("fileReciprocalRank"),
            });
          }
        }
      }
    }
  }
  return summary;
}

export async function evaluateCorpus({
  root,
  corpus,
  chunkers,
  rankers = DEFAULT_RANKERS,
  ks,
  db,
  embed,
  now = () => new Date(),
}: EvaluationOptions) {
  const tasks = await loadEvaluationTasks(root);
  const ids = tasks.map(({ id }) => id);
  const benchmarkRepos = new Set(ids);
  const { rows } = await db.query<InventoryRow>(
    `SELECT chunker, repo, path, count(*)::int AS chunks
     FROM public.code_chunks
     WHERE corpus = $1 AND chunker = ANY($2::text[])
     GROUP BY chunker, repo, path`,
    [corpus, chunkers],
  );
  const allRepoIds = new Map<ChunkerName, string[]>();
  const chunksPerChunker = Object.fromEntries(
    chunkers.map((chunker) => {
      const indexed = rows.filter((row) => row.chunker === chunker);
      if (!indexed.length)
        throw new IndexError(`Corpus ${corpus} has no chunks for ${chunker}.`);
      const repos = new Set(indexed.map(({ repo }) => repo));
      const missingRepo = ids.find((id) => !repos.has(id));
      if (missingRepo)
        throw new IndexError(
          `Corpus ${corpus} has no ${chunker} chunks for task ${missingRepo}.`,
        );
      const distractors = [...repos]
        .filter((repo) => !benchmarkRepos.has(repo))
        .sort();
      allRepoIds.set(chunker, [...ids, ...distractors]);
      return [chunker, indexed.reduce((sum, { chunks }) => sum + chunks, 0)];
    }),
  );
  const coveredFiles = new Set(
    rows.map(({ chunker, repo, path }) =>
      JSON.stringify([chunker, repo, path]),
    ),
  );
  const vectors = rankers.includes("embedding")
    ? await embed(tasks.map(({ query }) => query))
    : undefined;
  if (vectors && vectors.length !== tasks.length)
    throw new IndexError("Expected one embedding per benchmark task.");
  const keywordRankers = new Map<ChunkerName, ReturnType<typeof createBm25>>();
  if (rankers.includes("bm25")) {
    for (const chunker of chunkers) {
      const { rows: chunks } = await db.query<KeywordChunk>(
        `SELECT repo, path, start_line, end_line, symbol, kind, content
         FROM public.code_chunks
         WHERE corpus = $1 AND chunker = $2
         ORDER BY repo, path, start_line, end_line`,
        [corpus, chunker],
      );
      keywordRankers.set(chunker, createBm25(chunks));
    }
  }
  const details: Detail[] = [];
  for (const [i, task] of tasks.entries()) {
    const vector = vectors ? vectorString(vectors[i]) : null;
    for (const chunker of chunkers) {
      const missing = [...task.gold.keys()].filter(
        (path) => !coveredFiles.has(JSON.stringify([chunker, task.id, path])),
      );
      for (const ranker of rankers) {
        const keywords =
          ranker === "bm25"
            ? (keywordRankers.get(chunker)?.(task.query) ?? [])
            : undefined;
        for (const scope of scopes) {
          const ranked =
            keywords ??
            (
              await db.query<SearchHit>(
                `SELECT repo, path, start_line, end_line, symbol, kind, content,
                  embedding <=> $1::vector AS distance
           FROM public.code_chunks
           WHERE corpus = $2 AND chunker = $3 AND repo = ANY($4::text[])
           ORDER BY embedding <=> $1::vector, id
           LIMIT $5`,
                [
                  vector,
                  corpus,
                  chunker,
                  scope === "within-repo" ? [task.id] : allRepoIds.get(chunker),
                  rankedLimit,
                ],
              )
            ).rows;
          const scoped =
            keywords && scope === "within-repo"
              ? ranked.filter(({ repo }) => repo === task.id)
              : ranked;
          for (const filter of filters)
            details.push({
              taskId: task.id,
              split: task.split,
              chunker,
              ranker,
              scope,
              filter,
              ...scoreRanking(
                task,
                scoped,
                filter,
                ks,
                missing,
                ranker,
                benchmarkRepos,
              ),
            });
        }
      }
    }
  }
  return {
    settings: {
      model: EMBEDDING_MODEL,
      corpus,
      chunkers,
      rankers,
      ks,
      date: now().toISOString(),
      windowChars: DEFAULT_WINDOW_CHARS,
      overlapChars: {
        naive: DEFAULT_OVERLAP_CHARS,
        ast: 0,
        astFallback: DEFAULT_OVERLAP_CHARS,
      },
      maxQueryChars,
      rankedLimit,
      chunksPerChunker,
      reposPerChunker: Object.fromEntries(
        [...allRepoIds].map(([chunker, repos]) => [chunker, repos.length]),
      ),
      distractorReposPerChunker: Object.fromEntries(
        [...allRepoIds].map(([chunker, repos]) => [chunker, repos.length - ids.length]),
      ),
      queries: tasks.map(({ id, split, truncated }) => ({
        taskId: id,
        split,
        truncated,
      })),
    },
    summary: summarize(details, chunkers, rankers, ks),
    details,
    missingGoldRows: details.filter(
      ({ missingGoldFiles }) => missingGoldFiles.length > 0,
    ).length,
  };
}

type Report = Awaited<ReturnType<typeof evaluateCorpus>>;

function countText(count: number, n: number, percent: number | null) {
  return `${count} of ${n}${percent === null ? "" : ` (${percent.toFixed(1)}%)`}`;
}

export function formatEvaluation(report: Report): string[] {
  const withN = (value: number | null, n: number) =>
    `${value?.toFixed(3) ?? "—"} (n=${n})`;
  const summary = [
    [
      "Split",
      "Chunker",
      "Ranker",
      "Scope",
      "Filter",
      "k",
      "Hit",
      "File hit",
      "Mean chars",
      "File recall",
      "Line MRR",
      "File MRR",
    ],
    ...report.summary.map((row) => [
      row.split === "heldout" ? "held-out" : row.split,
      row.chunker,
      row.ranker,
      row.scope,
      row.filter,
      String(row.k),
      countText(row.hit, row.n, row.hitPercent),
      countText(row.fileHit, row.n, row.fileHitPercent),
      row.meanCharacters?.toFixed(1) ?? "—",
      withN(row.fileRecall, row.n),
      withN(row.lineMrr, row.n),
      withN(row.fileMrr, row.n),
    ]),
  ];
  const details = [
    [
      "Task",
      "Split",
      "Chunker",
      "Ranker",
      "Scope",
      "Filter",
      "First hit",
      "Distance / BM25 score",
      "Top result",
      "Missing gold files",
      "Own repo @k",
      "Other benchmark @k",
      "Distractors @k",
    ],
    ...report.details.map((row) => [
      row.taskId,
      row.split === "heldout" ? "held-out" : row.split,
      row.chunker,
      row.ranker,
      row.scope,
      row.filter,
      String(row.firstHitRank ?? "none"),
      (row.firstHitDistance ?? row.firstHitScore)?.toFixed(4) ?? "—",
      row.top
        ? `${row.top.repo}/${row.top.path}:${row.top.startLine}-${row.top.endLine} (${row.top.symbol ?? "no symbol"})`
        : "none",
      row.missingGoldFiles.join(", ") || "—",
      row.atK.map(({ k, ownRepoChunks }) => `${k}:${ownRepoChunks}`).join(", "),
      row.atK
        .map(({ k, otherBenchmarkChunks }) => `${k}:${otherBenchmarkChunks}`)
        .join(", "),
      row.atK
        .map(({ k, distractorChunks }) => `${k}:${distractorChunks}`)
        .join(", "),
    ]),
  ];
  const table = (rows: string[][]) => {
    const widths = rows[0].map((_, i) =>
      Math.max(...rows.map((row) => row[i].length)),
    );
    return rows.map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i]))
        .join("  ")
        .trimEnd(),
    );
  };
  const n = report.settings.queries.length;
  const truncated = report.settings.queries
    .filter((task) => task.truncated)
    .map((task) => task.taskId);
  return [
    `Retrieval evaluation for ${report.settings.corpus} (${n} tasks)`,
    ...table(summary),
    "",
    "Per-task ranks after filtering",
    ...table(details),
    `Rows with missing gold files: ${report.missingGoldRows} of ${report.details.length}`,
    `Truncated queries: ${truncated.length} of ${n}${truncated.length ? ` (${truncated.join(", ")})` : ""}`,
  ];
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return (
    !path ||
    (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep))
  );
}

export async function evaluationOutputPath(
  path: string,
  benchRoot: string,
): Promise<string> {
  const target = resolve(path);
  if (inside(resolve(benchRoot), target))
    throw new IndexError("Write evaluation JSON outside bench/tasks.");
  const actualRoot = await realpath(benchRoot);
  const actualParent = await realpath(dirname(target)).catch(() => {
    throw new IndexError("Choose an existing directory for evaluation JSON.");
  });
  const canonical = join(actualParent, basename(target));
  if (inside(actualRoot, canonical))
    throw new IndexError("Write evaluation JSON outside bench/tasks.");
  return canonical;
}

export async function writeEvaluationJson(
  path: string,
  report: Report,
  redact: (text: string) => string,
) {
  const json = JSON.stringify(
    report,
    (_key, value: unknown) =>
      typeof value === "string" ? redact(value) : value,
    2,
  );
  try {
    await writeFile(path, json + "\n", { flag: "wx" });
  } catch {
    throw new IndexError(
      "Could not write evaluation JSON. Choose a new filename in an existing directory.",
    );
  }
}
