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

type Split = "dev" | "heldout";
type Scope = (typeof scopes)[number];
type FileFilter = (typeof filters)[number];
type ChunkerName = Chunker["name"];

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

function matchesFile(task: EvaluationTask, hit: SearchHit): boolean {
  return hit.repo === task.id && task.gold.has(hit.path);
}

function matchesLines(task: EvaluationTask, hit: SearchHit): boolean {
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
  ranked: SearchHit[],
  filter: FileFilter,
  ks: readonly number[],
  missingGoldFiles: string[] = [],
) {
  const candidates =
    filter === "all-files"
      ? ranked
      : ranked.filter(({ path }) => !path.split("/").includes("tests"));
  const firstHit = missingGoldFiles.length
    ? -1
    : candidates.findIndex((hit) => matchesLines(task, hit));
  const top = candidates[0];
  return {
    firstHitRank: firstHit === -1 ? null : firstHit + 1,
    firstHitDistance: firstHit === -1 ? null : candidates[firstHit].distance,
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
      return {
        k,
        hit: firstHit !== -1 && firstHit < k,
        fileHit:
          missingGoldFiles.length === 0 &&
          hits.some((hit) => matchesFile(task, hit)),
        characters: hits.reduce(
          (count, hit) => count + Array.from(hit.content).length,
          0,
        ),
      };
    }),
  };
}

interface Detail extends ReturnType<typeof scoreRanking> {
  taskId: string;
  split: Split;
  chunker: ChunkerName;
  scope: Scope;
  filter: FileFilter;
}

interface EvaluationOptions {
  root: string;
  corpus: string;
  chunkers: readonly ChunkerName[];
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
  ks: readonly number[],
) {
  const summary = [];
  for (const split of ["dev", "heldout", "all"] as const) {
    for (const chunker of chunkers) {
      for (const scope of scopes) {
        for (const filter of filters) {
          const rows = details.filter(
            (detail) =>
              (split === "all" || detail.split === split) &&
              detail.chunker === chunker &&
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
            summary.push({
              split,
              chunker,
              scope,
              filter,
              k,
              n,
              hit,
              fileHit,
              hitPercent: n ? (100 * hit) / n : null,
              fileHitPercent: n ? (100 * fileHit) / n : null,
              meanCharacters: n ? chars / n : null,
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
  ks,
  db,
  embed,
  now = () => new Date(),
}: EvaluationOptions) {
  const tasks = await loadEvaluationTasks(root);
  const ids = tasks.map(({ id }) => id);
  const { rows } = await db.query<InventoryRow>(
    `SELECT chunker, repo, path, count(*)::int AS chunks
     FROM public.code_chunks
     WHERE corpus = $1 AND chunker = ANY($2::text[])
     GROUP BY chunker, repo, path`,
    [corpus, chunkers],
  );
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
      return [chunker, indexed.reduce((sum, { chunks }) => sum + chunks, 0)];
    }),
  );
  const coveredFiles = new Set(
    rows.map(({ chunker, repo, path }) =>
      JSON.stringify([chunker, repo, path]),
    ),
  );
  const vectors = await embed(tasks.map(({ query }) => query));
  if (vectors.length !== tasks.length)
    throw new IndexError("Expected one embedding per benchmark task.");
  const details: Detail[] = [];
  for (const [i, task] of tasks.entries()) {
    const vector = vectorString(vectors[i]);
    for (const chunker of chunkers) {
      const missing = [...task.gold.keys()].filter(
        (path) => !coveredFiles.has(JSON.stringify([chunker, task.id, path])),
      );
      for (const scope of scopes) {
        const { rows: ranked } = await db.query<SearchHit>(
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
            scope === "within-repo" ? [task.id] : ids,
            rankedLimit,
          ],
        );
        for (const filter of filters)
          details.push({
            taskId: task.id,
            split: task.split,
            chunker,
            scope,
            filter,
            ...scoreRanking(task, ranked, filter, ks, missing),
          });
      }
    }
  }
  return {
    settings: {
      model: EMBEDDING_MODEL,
      corpus,
      chunkers,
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
      queries: tasks.map(({ id, split, truncated }) => ({
        taskId: id,
        split,
        truncated,
      })),
    },
    summary: summarize(details, chunkers, ks),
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
  const summary = [
    [
      "Split",
      "Chunker",
      "Scope",
      "Filter",
      "k",
      "Hit",
      "File hit",
      "Mean chars",
    ],
    ...report.summary.map((row) => [
      row.split === "heldout" ? "held-out" : row.split,
      row.chunker,
      row.scope,
      row.filter,
      String(row.k),
      countText(row.hit, row.n, row.hitPercent),
      countText(row.fileHit, row.n, row.fileHitPercent),
      row.meanCharacters?.toFixed(1) ?? "—",
    ]),
  ];
  const details = [
    [
      "Task",
      "Split",
      "Chunker",
      "Scope",
      "Filter",
      "First hit",
      "Distance",
      "Top result",
      "Missing gold files",
    ],
    ...report.details.map((row) => [
      row.taskId,
      row.split === "heldout" ? "held-out" : row.split,
      row.chunker,
      row.scope,
      row.filter,
      String(row.firstHitRank ?? "none"),
      row.firstHitDistance?.toFixed(4) ?? "—",
      row.top
        ? `${row.top.repo}/${row.top.path}:${row.top.startLine}-${row.top.endLine} (${row.top.symbol ?? "no symbol"})`
        : "none",
      row.missingGoldFiles.join(", ") || "—",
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
