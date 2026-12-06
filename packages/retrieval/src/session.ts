import pg from "pg";
import type { QueryResultRow } from "pg";
import { createEmbeddingSession } from "./embed.js";
import { IndexError, vectorString } from "./index.js";
import { rankIndexedChunks, sourceOnlyChunks } from "./search.js";
import type { SearchDatabase, SearchHit } from "./search.js";
import type { Chunker } from "./types.js";

export interface RepoRetrievalOptions {
  repo: string;
  corpus: string;
  chunker: Chunker["name"];
}

export interface RepoRetriever {
  search(query: string, k: number): Promise<SearchHit[]>;
  close(): Promise<void>;
}

interface RetrievalDatabase extends SearchDatabase {
  close(): Promise<void>;
}

function createDatabase(url: string): RetrievalDatabase {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5_000 });
  pool.on("error", () => {});
  return {
    query<Row extends QueryResultRow>(sql: string, values: unknown[]) {
      return pool.query<Row>(sql, values);
    },
    close: () => pool.end(),
  };
}

export async function openRepoRetrieval(
  { repo, corpus, chunker }: RepoRetrievalOptions,
  {
    connectionString = process.env.DATABASE_URL,
    makeDatabase = createDatabase,
    makeEmbedding = createEmbeddingSession,
  } = {},
): Promise<RepoRetriever> {
  if (!connectionString?.trim())
    throw new IndexError("Set DATABASE_URL to use code retrieval.");
  const corpusArg = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(corpus) ? corpus : "<corpus>";
  const command = `npm run retrieval -- index --bench --chunker ${chunker} --corpus ${corpusArg}`;
  const db = makeDatabase(connectionString);
  try {
    let indexed: boolean;
    try {
      const { rows } = await db.query<{ indexed: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM public.code_chunks
           WHERE corpus = $1 AND chunker = $2 AND repo = $3
         ) AS indexed`,
        [corpus, chunker, repo],
      );
      indexed = rows[0]?.indexed === true;
    } catch {
      throw new IndexError(`Could not check the retrieval index. Check Postgres and the retrieval schema. Build the index with: ${command}`);
    }
    if (!indexed)
      throw new IndexError(`No ${chunker} retrieval chunks for task ${repo} in corpus ${corpus}. Build the index with: ${command}`);
    const model = makeEmbedding();
    let closing: Promise<void> | undefined;
    return {
      async search(query, k) {
        const [embedding] = await model.embed([query]);
        const ranked = await rankIndexedChunks(db, vectorString(embedding), corpus, chunker, [repo]);
        return sourceOnlyChunks(ranked).slice(0, k);
      },
      close() {
        return closing ??= Promise.allSettled([db.close(), model.close()]).then((results) => {
          if (results.some(({ status }) => status === "rejected"))
            throw new IndexError("Could not close retrieval resources.");
        });
      },
    };
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
}
