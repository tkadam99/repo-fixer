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
npm run retrieval -- eval --corpus benchmark --chunkers naive,ast --ks 1,3,5 --json retrieval-eval.json
```

Evaluation reads an existing indexed corpus through `DATABASE_URL`.
`--chunkers` defaults to `naive,ast` and `--ks` defaults to `1,3,5`.
Optional JSON goes to a new file outside `bench/tasks`.

The query is the trimmed issue body, capped at 2,000 characters. Gold ranges
come from the old side of the reference patch hunks. A pure insertion uses
its old-side anchor line. Rankings fetch up to 50 chunks by cosine distance
from either the task's own repo or all benchmark repos. The source-only
ranking removes any path with a `tests` segment before taking the top k.

- **Hit@k** counts a task when a top-k chunk is from the task's repo and a gold
  file, and its inclusive line range overlaps an old-side gold range.
- **File-hit@k** counts a task when a top-k chunk is from a gold file in the
  task's repo, regardless of its line range.
- **Mean characters** averages the sum of the returned chunk lengths per task.
  It counts each returned chunk in full, including overlap.

The table reports counts and percentages for dev, held-out, and all tasks,
with the sample size for each. Rows with missing gold files are flagged and
scored as misses. Per-task first-hit ranks follow the chosen path filter.
