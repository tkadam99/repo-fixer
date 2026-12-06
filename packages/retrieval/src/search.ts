import { IndexError, vectorString } from "./index.js";
import type { QueryResultRow } from "pg";
import type { Chunker } from "./types.js";

export interface SearchHit {
  repo: string;
  path: string;
  start_line: number;
  end_line: number;
  symbol: string | null;
  kind: string;
  content: string;
  distance: number;
}

export interface SearchDatabase {
  query<Row extends QueryResultRow>(
    sql: string,
    values: unknown[],
  ): Promise<{ rows: Row[] }>;
}

export const rankedCandidateLimit = 50;

export function sourceOnlyChunks<Hit extends { path: string }>(
  hits: Hit[],
): Hit[] {
  return hits.filter(({ path }) => !path.split("/").includes("tests"));
}

export async function rankIndexedChunks(
  db: SearchDatabase,
  vector: string,
  corpus: string,
  chunker: Chunker["name"],
  repos: readonly string[],
): Promise<SearchHit[]> {
  const { rows } = await db.query<SearchHit>(
    `SELECT repo, path, start_line, end_line, symbol, kind, content,
                  embedding <=> $1::vector AS distance
           FROM public.code_chunks
           WHERE corpus = $2 AND chunker = $3 AND repo = ANY($4::text[])
           ORDER BY embedding <=> $1::vector, id
           LIMIT $5`,
    [vector, corpus, chunker, repos, rankedCandidateLimit],
  );
  return rows;
}

interface SearchOptions {
  corpus: string;
  chunker: Chunker["name"];
  query: string;
  k: number;
  repo?: string;
  embed: (texts: string[]) => Promise<number[][]>;
  db: SearchDatabase;
}

export async function searchChunks({
  corpus,
  chunker,
  query,
  k,
  repo,
  embed,
  db,
}: SearchOptions) {
  const [embedding] = await embed([query]);
  if (!embedding)
    throw new IndexError("Expected an embedding for the search query.");
  const { rows } = await db.query<SearchHit>(
    `SELECT repo, path, start_line, end_line, symbol, kind, content,
            embedding <=> $1::vector AS distance
     FROM public.code_chunks
     WHERE corpus = $2 AND chunker = $3 AND ($4::text IS NULL OR repo = $4)
     ORDER BY embedding <=> $1::vector
     LIMIT $5`,
    [vectorString(embedding), corpus, chunker, repo ?? null, k],
  );
  return rows;
}

export function formatSearchHit(hit: SearchHit, rank: number) {
  const header = `${rank}. ${hit.distance.toFixed(4)} ${hit.repo}/${hit.path}:${hit.start_line}-${hit.end_line} symbol=${hit.symbol ?? "-"} kind=${hit.kind}`;
  return [header, ...hit.content.split(/\r?\n/, 3)].join("\n");
}
