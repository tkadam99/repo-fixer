# Retrieval indexing

This package splits source into chunks and stores 384-dimensional embeddings
in Postgres with pgvector. It embeds only source text. Paths and symbols are
stored separately. The first indexing or search run that needs the model
downloads its weights. Inference runs locally on the CPU.

From the repo root:

```sh
npm install
npm run build -w @repo-fixer/retrieval
npm run retrieval -- index --bench --chunker naive --corpus benchmark --dry-run
npm run retrieval -- index --bench --chunker ast --corpus benchmark --dry-run
```

A dry run reports chunk counts and sizes per repo. AST dry runs also report
counts by kind. Dry runs need neither the embedding model nor Postgres. In
benchmark mode, the indexer reads only each task's `repo/` directory. With
`--root <dir>`, each immediate subfolder is treated as a repo.

Add repeatable `--extra-root <dir>` flags to `--bench` to index benchmark
and distractor repos together:

```sh
npm run retrieval -- index --bench --extra-root corpus-extra --chunker naive --corpus pooled
```

Each immediate subfolder of an extra root is a repo. Repo IDs must be unique
across all roots, and extra roots must be outside `bench/tasks`. Index all
roots in one command because each run replaces the entire corpus for that
chunker. A pooled dry run labels benchmark and extra repos and prints group
totals. Use permissively licensed distractor repos and keep them out of Git.

With the pgvector Postgres image running and `DATABASE_URL` set for the
harness owner, apply the retrieval schema and index a corpus:

```sh
npm run db:retrieval
npm run retrieval -- index --bench --chunker naive --corpus benchmark
npm run retrieval -- index --bench --chunker ast --corpus benchmark
npm run retrieval -- index --root ./local-repos --chunker naive --corpus local
npm run retrieval -- search --corpus benchmark --chunker ast --query "..." --k 5
```

Successful indexing atomically replaces the named corpus and chunker. The
naive chunker splits an overlong line into windows with the same line number.
The current schema allows only one row per line range. Indexing fails before
replacing a corpus if it encounters such a line. Use a dry run to inspect
chunk sizes.

The AST chunker uses a local tree-sitter WASM grammar for Python. It keeps
decorators with definitions, uses qualified names, separates class context
from methods, and groups other top-level code into module chunks. Larger units
split between statements. A single oversized statement stays intact. The
chunks retain their original line ranges. Python syntax errors and
JavaScript/TypeScript files use naive windows. In that fallback, parts of one
long line are kept together to preserve a unique line range. WASM loading
errors stop the command.

Search uses a read-only Postgres query to return the closest chunks by cosine
distance. It takes up to 2,000 query characters, returns five results by
default, and supports `--k` from 1 to 20 and an optional `--repo <id>` filter.

Known audit findings: npm audit reports three high-severity issues in dependencies of @huggingface/transformers 3.8.1. Two come from the sharp image library, which this package never uses because it embeds text only. The third is in tar, which extracts archives; nothing here extracts untrusted archives, and npm audit fix cannot reach the patched version without a breaking upgrade. The only fix for sharp is the 4.x major version of the embedding library. I have not adopted it because it could change the embeddings the retrieval measurements rely on. I will revisit this when I can re-run the measurements.

## Evaluate retrieval

```sh
npm run retrieval -- eval --corpus benchmark --chunkers naive,ast --rankers embedding,bm25 --ks 1,3,5 --json retrieval-eval.json
```

Evaluation reads an existing indexed corpus through `DATABASE_URL`.
`--chunkers` defaults to `naive,ast`, `--rankers` defaults to
`embedding,bm25`, and `--ks` defaults to `1,3,5`. Use
`--rankers bm25` to evaluate keywords without loading the embedding model.
Optional JSON goes to a new file outside `bench/tasks`.

The query is the trimmed issue body, capped at 2,000 characters. Gold ranges
come from the old side of the reference patch hunks. A pure insertion uses
its old-side anchor line. The embedding ranker fetches up to 50 chunks by
cosine distance. Both rankers use either the task's own repo or all indexed
repos for the chunker, including distractors. A repo is a distractor if its
ID does not match a benchmark task folder. Queries and gold files still come
from benchmark tasks. The source-only ranking removes any path with a
`tests` segment before taking the top k.

BM25 splits text on characters other than letters and decimal digits,
including underscores, then splits camelCase and acronym boundaries.
It lowercases tokens and discards tokens shorter than two characters. It uses
unique query tokens, with no stopword list or stemming. For each term with
chunk frequency `f`, the score adds
`IDF * f * (k1 + 1) / (f + k1 * (1 - b + b * len / avgLen))`, with
`k1 = 1.2`, `b = 0.75`, and
`IDF = ln(1 + (N - n + 0.5) / (n + 0.5))`. Here `N` is the number of
chunks, `n` is the number containing the term, `len` is the chunk's token
count, and `avgLen` is the mean token count per chunk. BM25 computes corpus
statistics across every stored chunk for that chunker. Scope only restricts
which chunks can be returned. BM25 ranks every positive-score candidate,
breaking score ties by repo, path, and starting line in ascending order.

- **Hit@k** counts a task when a top-k chunk is from the task's repo and a gold
  file, and its inclusive line range overlaps an old-side gold range.
- **File-hit@k** counts a task when a top-k chunk is from a gold file in the
  task's repo, regardless of its line range.
- **Mean characters** averages the sum of the returned chunk lengths per task.
  It counts each returned chunk in full, including overlap.
- **File-recall@k** averages the fraction of distinct gold files retrieved per
  task. A gold file counts once when any top-k chunk comes from that file in
  the task's repo. An empty gold set contributes zero.
- **Line MRR@k** averages `1 / rank` of the first line-overlap hit in the
  filtered top k, with zero for a miss.
- **File MRR@k** uses the first file-level hit in the filtered top k, with
  zero for a miss.

The table reports counts and percentages for dev, held-out, and all tasks,
with the sample size for each. Rows with missing gold files are flagged and
count as misses for hit@k and file-hit@k. File recall keeps missing files in
the denominator, and MRR uses the matches that are present. Per-task rows
also count top-k chunks from the task's own repo, other benchmark repos, and
distractor repos. JSON settings include the number of repos, chunks, and
distractor repos per chunker.

Retrieval evaluation (2026-12-05, `results/retrieval-eval-bm25-2026-12-05.json`). Query: each task's issue text. Gold: lines changed by the reference patch. Scope: within the task's repo, source files only; hit@1/3/5 over all 12 tasks (9 dev, 3 held-out). Embedding (all-MiniLM-L6-v2) with naive chunks: 9, 11, 12 of 12, returning 610, 1,630 and 1,749 characters on average. Embedding with AST chunks: 5, 8, 11 of 12 (188, 542, 870 characters). BM25 (k1 1.2, b 0.75, settings fixed in advance) with naive chunks: 6, 11, 11 of 12; with AST chunks: 4, 6, 8 of 12. Searching across all 12 repos widens the gap: naive at k=3 scores 11 of 12 with embeddings and 6 of 12 with BM25. BM25 found `py-002` at no k, because its issue text shares no words with the code. Task files are only 20 to 37 lines, so one naive chunk often covers a whole file, and this benchmark cannot show the benefit of function-level chunks. n=12, one embedding model, one run, no tuning. Differences of one or two tasks are noise.
