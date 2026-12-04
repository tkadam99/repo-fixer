# Retrieval indexing

This package splits Python and JavaScript/TypeScript source into line-based
windows and stores 384-dimensional embeddings in Postgres with pgvector.
The first real indexing run downloads the model weights. Inference runs
locally on the CPU.

From the repo root:

```sh
npm install
npm run build -w @repo-fixer/retrieval
npm run retrieval -- index --bench --chunker naive --corpus benchmark --dry-run
```

A dry run reports chunk counts and sizes per repo. It does not load the model
or connect to Postgres. In benchmark mode, the indexer reads only each task's
`repo/` directory. With `--root <dir>`, each immediate subfolder is treated as
a repo.

With the pgvector Postgres image running and `DATABASE_URL` set for the
harness owner, apply the retrieval schema and index a corpus:

```sh
npm run db:retrieval
npm run retrieval -- index --bench --chunker naive --corpus benchmark
npm run retrieval -- index --root ./local-repos --chunker naive --corpus local
```

Successful indexing atomically replaces the named corpus and chunker. The
naive chunker splits an overlong line into windows with the same line number.
The current schema allows only one row per line range. Indexing fails before
replacing a corpus if it encounters such a line. Use a dry run to inspect
chunk sizes. The AST chunker is planned.
