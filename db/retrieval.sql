\set ON_ERROR_STOP on
BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.code_chunks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  corpus text NOT NULL,
  repo text NOT NULL,
  path text NOT NULL,
  chunker text NOT NULL CHECK (chunker IN ('naive', 'ast')),
  kind text NOT NULL,
  symbol text,
  start_line integer NOT NULL,
  end_line integer NOT NULL CHECK (end_line >= start_line),
  content text NOT NULL,
  embedding vector(384) NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (corpus, chunker, repo, path, start_line, end_line)
);

CREATE INDEX IF NOT EXISTS code_chunks_embedding_hnsw_idx
  ON public.code_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS code_chunks_corpus_chunker_idx
  ON public.code_chunks (corpus, chunker);

COMMIT;
