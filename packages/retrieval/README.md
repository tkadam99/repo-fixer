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
