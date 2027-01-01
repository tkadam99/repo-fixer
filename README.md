# repo-fixer

repo-fixer is an LLM agent that fixes bugs in small Python projects from symptom-only issue reports. The harness grades each proposed patch by running tests in a Docker sandbox with no network. The hand-built benchmark has 12 tasks.

**Built**. Docker sandbox, LLM client with a disk cache and rate limiting, grading harness, 12-task benchmark, agent loop and toolbox, Postgres recording, agent CLI, opt-in `run_tests`, a local MCP server ([on npm](https://www.npmjs.com/package/@tkadam99/repo-fixer-mcp)), an issue-to-draft-PR command, a local read-only dashboard over the recorded runs, a standalone code retrieval package with a pgvector index, two chunkers, and offline evaluation, and an opt-in `retrieve_code` agent tool.

## Results

These runs used `gemini-3.5-flash-lite` at temperature 0 on Python tasks.

### Dev (n=9)

| Setup                              | Resolved     | Avg. tokens per run (input + output) | Avg. rounds |
| ---------------------------------- | ------------ | ------------------------------------ | ----------- |
| v1 baseline                        | 7/9          | 13.3k                                | 8.8         |
| v1 + round warning                 | 7/9          | —                                   | —          |
| v2                                 | 7/9          | 13.6k                                | 8.8         |
| v3 + `run_tests`                 | 8/9          | 17.1k                                | 10.1        |
| v3 + `run_tests`, MCP, 12 rounds | 8/9          | 18.5k                                | 10.1        |
| v3 + `run_tests`, 20 rounds      | 9/9 inferred | —                                   | —          |

Through its own MCP server (`--tools mcp`, `exp-mcp` and `exp-mcp-retry`), the agent matched the direct-mode result (`exp-runtests`): 8/9 resolved and 10.1 average rounds. `py-002` hit the 12-round limit in both modes. Average input tokens were about 18,100 through MCP and 16,800 in direct mode (about 18,500 and 17,100 including output), a small gap that could be run-to-run noise. The first MCP attempt counted 7/9 on first attempts; the result is 8/9 after the retry.

Only `py-002` was rerun with 20 rounds. It resolved in 17 rounds. The other eight dev tasks resolved in 11 rounds or fewer under the earlier cap, so their 20-round outcomes are inferred.

### Held-out (n=3)

**3/3 resolved** with v3, `run_tests`, and a 20-round cap. The first `py-012` attempt stopped with a model API error (`llm_error`) after 3 rounds. The task resolved on one retry with identical settings. Both attempts are stored in Postgres.

In the dev comparisons above, the only setup that improved the dev score enabled test feedback with `run_tests` and added a prompt line telling the agent to use it. It resolved `py-003`, where the agent had previously tried to patch the wrong function. The prompt-only variant showed no measurable gain. The round warning also showed none, but 77 of its 79 rounds replayed from the cache, so it was a weak test. `py-002` hit the 12-round cap after spending its first eight rounds searching and listing files, including repeated discovery.

### Retrieval in the agent (dev, n=9)

All arms used `gemini-3.5-flash-lite`, `run_tests`, a 12-round cap, and one run per dev task.

| Setup                                          | Resolved | Avg. rounds | Avg. tokens per run (input + output) | Runs that called `retrieve_code` |
| ---------------------------------------------- | -------: | ----------: | -----------------------------------: | ---------------------------------- |
| No retrieval (v3, `exp-runtests`)            |      8/9 |        10.1 |                               17,072 | n/a                                |
| Tool available (v3, `exp-retrieval`)         |      8/9 |         9.4 |                               17,144 | 1 of 9 (a replayed run)            |
| Retrieval-first (v4, `exp-retrieval-prompt`) |      9/9 |         9.1 |                               16,532 | 9 of 9                             |

None of the 8 independent v3 runs used the available tool. With the v4 instruction, every run called it once at round 1. I treat 9/9 against 8/9 as a one-task difference within run-to-run noise. The extra resolved task was `py-002`. It hit the cap in the earlier 12-round runs and resolved in 10 rounds with v4, a suggestive result from one run.

The average-round differences fit within the 1 to 2 round gaps seen between runs that did not use the tool. The token differences also come from single runs per task, so their variance is unknown. Under the rule set before the experiment, I kept the final setup without retrieval and skipped a retrieval run on held-out. The existing held-out 3/3 stands.

## Limits

- The benchmark covers 12 Python tasks and one model. Each configuration has one run per task, with the disclosed `py-012` and `py-001` retries. Temperature 0 and cached replays give no estimate of run-to-run variance.
- The first MCP `py-001` attempt (`exp-mcp`) had a grader infrastructure error and produced no verdict. The retry (`exp-mcp-retry`) reached the 12-round limit and produced a passing patch. The MCP score uses that retry's verdict.
- Before the fix, two identical `py-001` runs replayed rounds 1 through 5 and made a live call in round 6 because pytest's elapsed time changed the test result sent to the model. `run_tests` now strips that elapsed time, and a repeat of `py-001` replayed all 10 rounds. Other tasks are unchecked.
- The `run_tests` tool and the prompt line telling the agent to use it were added together, so I cannot say which one fixed `py-003`.
- The round-warning experiment replayed 77 of its 79 rounds from the cache, because the warning appears only near the round limit. Only the two runs that reached the cap made a live call.
- The final configuration was chosen on dev, so its dev results are optimistic.
- The tests accept any patch that passes. For `py-001`, an agent patch importing and using `math.ceil` passed the same tests as the one-line reference fix. A source patch could also special-case pytest.
- The held-out tasks' reference fixes are now public in this repo, so the held-out result can no longer be treated as a blind test for anyone who reruns it.
- Google may use free-tier prompts to improve its products. The evaluation sends only public benchmark content.

## Architecture

```mermaid
flowchart LR
    CLI[Agent CLI] --> Agent[Agent loop]
    Agent --> LLM[LLM client with disk cache and rate limiter]
    LLM --> Gemini[Gemini]
    Agent --> Tools[Toolbox]
    Tools --> Workspace[Temporary Git workspace]
    Agent --> Patch[Candidate patch]
    Patch --> Harness[Evaluation harness]
    Harness --> Sandbox[Docker sandbox with no network]
    Sandbox --> Verdict[Verdict]
    Verdict --> DB[(Postgres)]
```

| Package        | Role                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------- |
| `core`       | Shared task and run types                                                                   |
| `harness`    | Loads tasks, prepares workspaces, grades patches in Docker, and provides Postgres recording |
| `llm`        | OpenAI-compatible HTTP client with retries, rate limits, and a disk cache                   |
| `tools`      | Shared workspace toolbox                                                                    |
| `agent`      | CLI, prompts, and model-and-tool loop                                                       |
| `mcp-server` | Local stdio server that exposes the shared toolbox to MCP clients                           |
| `retrieval`  | Code indexing with naive and AST chunks, plus offline retrieval evaluation                  |

See the [MCP server guide](packages/mcp-server/README.md) for setup and its host-command safety notes.

Run it from npm against any Python repo:

```sh
npx @tkadam99/repo-fixer-mcp --root /path/to/python/repo
```

(Read-only by default. Edits need `--allow-edits` and test running needs `--test-command`. See the guide for the host-execution warning.)

The agent uses the in-process toolbox by default. With `--tools mcp`, it sends repository file tool calls over stdio to its own MCP server, rooted at the temporary workspace. In MCP mode, `run_tests` still runs locally through the agent's Docker sandbox.

## Benchmark

Each task starts with one injected bug and one failing target test. Most bugs are one-line changes. `py-008-discount-mutation` is the multi-line exception. The agent reads the symptom-only `issue.md` and works on a copy of `repo/`. The task manifest, `reference.patch`, and `description.md` live alongside `repo/`, outside the agent's workspace.

Before grading, the harness restores `tests/` and `pytest.ini` and runs pytest with `--noconftest`. It runs the target test first, then the full suite unless the target times out. It checks the timeout flag first, then maps pytest exit code `0` to pass, `1` to test failure, and `5` to no tests collected. Other codes and a missing exit code are errors. A patch resolves a task when both the target and the suite pass.

The `run-all` check verifies that the empty patch fails the target and the reference patch resolves the task without touching protected paths. The held-out tasks are `py-004-adjacent-slots`, `py-009-average-division`, and `py-012-stale-stock`.

| Task ID                      | Category            | Difficulty | Split   |
| ---------------------------- | ------------------- | ---------- | ------- |
| `py-001-pagination`        | off-by-one          | easy       | dev     |
| `py-002-config-defaults`   | falsy-default       | medium     | dev     |
| `py-003-null-email`        | none-handling       | easy       | dev     |
| `py-004-adjacent-slots`    | boundary-condition  | medium     | heldout |
| `py-005-shared-default`    | mutable-default     | easy       | dev     |
| `py-006-tie-order`         | sort-tie-break      | easy       | dev     |
| `py-007-username-regex`    | regex-anchor        | medium     | dev     |
| `py-008-discount-mutation` | input-mutation      | medium     | dev     |
| `py-009-average-division`  | integer-division    | easy       | heldout |
| `py-010-window-range`      | comparison-operator | easy       | dev     |
| `py-011-free-shipping`     | boolean-logic       | medium     | dev     |
| `py-012-stale-stock`       | cross-file-key      | hard       | heldout |

## Code retrieval

The retrieval package indexes source code and ranks chunks for a query. It compares naive windows with Python AST chunks and compares embedding search with BM25 keyword search. The offline evaluation asks whether the search ranks the code touched by a reference fix near the top.

The agent can use the index through the opt-in `retrieve_code` tool. Add `--retrieval` to `agent run` or `agent run-dev` to enable it, with `--retrieval-chunker` and `--retrieval-corpus` available to override the AST and benchmark defaults. The dev comparison used AST embeddings, excluded `tests/`, searched only the task's own repo, and capped retrieval at 6 calls per run.

The `pooled` corpus combines the 12 benchmark repos with three local distractor repos containing 7,585 nonblank Python lines. The naive index contains 412 chunks (69 benchmark and 343 distractor chunks). The AST index contains 920 chunks in the pool and 293 in the benchmark-only index. There were no missing gold files across 192 detail rows and none of the 12 queries was truncated.

`Xenova/all-MiniLM-L6-v2` runs on CPU through `@huggingface/transformers` 3.8.1 and produces 384-dimensional embeddings stored in pgvector on PostgreSQL 16 with an HNSW cosine index. The original plan was to prefix AST chunks with the path and signature. Both chunkers embed source text alone so the comparison uses the same input format. Python AST parsing uses `web-tree-sitter` and `tree-sitter-wasms`. JavaScript, TypeScript, and files with syntax errors use naive windows of up to 1,200 characters with 200 characters of overlap.

I used the planned fallback of 12 issue queries in place of 40. Each query is capped at 2,000 characters, and the gold ranges are the old-side hunk lines in `reference.patch`. Hit@k requires an overlapping range in a gold file, while file-hit@k checks only the file. The within-repo scope searches the task's repo. The all-repos scope searches the pool. The source-only filter excludes paths with a `tests` segment.

The BM25 baseline was fixed before seeing the results. It splits on non-alphanumerics, underscores, and camelCase, lowercases tokens, and drops tokens shorter than two characters. It uses no stopword list or stemming. BM25 computes statistics across the corpus per chunker with `k1 = 1.2` and `b = 0.75`, and ranks every chunk with a positive score. Embedding search takes the top 50 candidates. I did not tune either ranker after seeing the results.

### Source-only results at k=5

The hit, file-hit, MRR, and character columns use all repos (n=12). The final column uses only the task's own repo.

| Chunker + ranker  |  Hit | File hit | Line MRR | File MRR | Mean characters | Within-repo hit |
| ----------------- | ---: | -------: | -------: | -------: | --------------: | --------------: |
| Naive + embedding | 9/12 |     9/12 |    0.653 |    0.653 |         3,690.7 |           12/12 |
| AST + embedding   | 8/12 |     9/12 |    0.500 |    0.646 |         1,128.8 |           11/12 |
| Naive + BM25      | 4/12 |     4/12 |    0.292 |    0.292 |         4,879.2 |           11/12 |
| AST + BM25        | 4/12 |     4/12 |    0.229 |    0.236 |         3,568.5 |            8/12 |

| Chunker + ranker  | All-repos dev hit (n=9) | All-repos held-out hit (n=3) |
| ----------------- | ----------------------: | ---------------------------: |
| Naive + embedding |                     7/9 |                          2/3 |
| AST + embedding   |                     6/9 |                          2/3 |
| Naive + BM25      |                     3/9 |                          1/3 |
| AST + BM25        |                     3/9 |                          1/3 |

- Across the pool, embeddings hit 8 or 9 of 12 and BM25 hit 4 of 12, a gap of 4 to 5 tasks, with distractors filling 4 or 5 of the top 5 naive BM25 slots for `py-005`, `py-007`, `py-008`, and `py-012`.
- Naive and AST were within one task on hit@5, and AST returned about 30% as much text as naive with embeddings.
- Excluding `tests/` changed within-repo naive embedding hit@1 from 2/12 to 9/12, which is consistent with issue wording resembling test names.
- The dev and held-out splits favored embeddings in this run, and the three held-out tasks are too few to support a conclusion.

Distractor repos, all MIT:

- [schedule](https://github.com/dbader/schedule) (MIT), commit 82a43db1b938d8fdf60103bd41f329e06c8d3651
- [python-slugify](https://github.com/un33k/python-slugify) (MIT), commit 061663bad46b2b2f765a7f46c9a3fb8e3bddf288
- [humanize](https://github.com/python-humanize/humanize) (MIT), commit 8faaddc54607624e0acf3bce59f85b400969db24

To reproduce the pooled corpus, use `git init` to create a repo folder under Git-ignored `corpus-extra/` for each distractor. In each folder, run `git remote add origin <repo-url>`, `git fetch --depth 1 origin <commit>`, and `git checkout FETCH_HEAD`.

See the [retrieval package guide](packages/retrieval/README.md) for commands and metric definitions.

### Retrieval limits

- The tool searches original indexed code. Edits made during the run are outside that index.
- The tool stays in the agent process, including in MCP mode. The published MCP server excludes it because it requires Postgres and a local model.
- The comparison used 12 queries, three distractor repos, Python only, one embedding model, my untuned BM25 implementation, and one run per setup.
- The offline evaluation measures whether search returns the right code. It uses issue-length queries, while the agent writes short queries.
- The dev baseline was an earlier recorded run. Each arm has one run per task, which gives no estimate of variance.
- I added the v4 instruction after seeing that v3 left the tool unused in the independent runs. The retrieval-first arm changes both the tool and the instruction relative to the baseline, so it cannot isolate their effects.
- In `exp-retrieval`, all 12 rounds of `py-002` replayed from `smoke-retrieval`, and `py-001` replayed its first 3 rounds from the same namespace. Both `exp-retrieval` rows count toward the 8/9 result. Only the original runs in `smoke-retrieval` are excluded.
- These are small repos where the agent can already find files in a few rounds.

## Agent and sandbox safety

The sandbox runs tests with these Docker controls:

- `--network none` and `--pull never` disable container networking and require a local image.
- `--memory`, `--memory-swap`, `--cpus`, and `--pids-limit` cap resources.
- `--read-only` makes the container filesystem read-only. `--tmpfs` gives `/tmp` writable space with `nosuid`, `nodev`, and `noexec`.
- `--cap-drop ALL`, `--security-opt no-new-privileges`, and `--user sandbox:sandbox` limit privileges.
- `--mount` binds the fixture read-only at `/workspace` with recursive mounts disabled. `--workdir /workspace` sets the test directory.
- `--log-driver none` disables Docker log persistence. The runner bounds captured output and uses a unique `--name` to stop the container on timeout. `--rm` removes it when it exits.

The toolbox confines file paths to the workspace, rejects symlinks, hides `.git`, and refuses edits to `tests/` and `pytest.ini`. The optional `run_tests` tool runs a fixed command in the sandbox and takes no model-supplied arguments. The CLI requires `--allow-held-out` for single held-out runs and only selects dev tasks for batches. The CLI and recorder redact API keys and database connection strings from diagnostics and recorded output.

Tests cover path escapes, symlinks, protected-path aliases, secret redaction, and the held-out guard. Docker integration tests cover attempts to alter grading via tests, conftest hooks, or pytest configuration, plus timeout cleanup. Containers share the host kernel.

## Quick start

Install a supported Node.js version (20.19+, 22.13+, or 24+, on the supported release lines), Git, and Docker with Compose. Get a free-tier Gemini API key for live runs.

From the repo root, install dependencies:

```sh
npm install
```

Copy `.env.example` to `.env`. For live runs, set `LLM_API_KEY` and `LLM_MODEL` in `.env`. The example already sets Gemini's OpenAI-compatible endpoint and the local database URL. Keep `.env` private.

```sh
npm run db:up
npm run db:schema
npm run sandbox:build
npm run build
```

Check all benchmark fixtures without model requests or database writes. This command needs `.env` to exist but works with a blank API key.

```sh
npm run harness -- run-all --no-db
```

Run the agent on one dev task or on the dev split:

```sh
npm run agent -- run --task py-001-pagination --prompt v3 --run-tests --max-rounds 20 --namespace local-single
npm run agent -- run-dev --prompt v3 --run-tests --namespace local-dev
```

`--prompt` versions `v1` through `v3` work as before. `v4` adds a retrieval-first instruction and requires `--retrieval`, which enables the opt-in `retrieve_code` tool (see [Code retrieval](#code-retrieval)). `--run-tests` enables sandboxed test feedback. `--namespace` labels Postgres runs and `--no-db` skips recording. `--max-rounds` and `--allow-held-out` apply only to `run`. Both commands use a 12-round cap by default.

## Issue to PR

```sh
npm run agent -- fix-issue --issue https://github.com/OWNER/REPO/issues/123 --no-db
```

The default is a dry run. It clones the public repository into a temporary directory, attempts a fix, runs pytest in the no-network Docker sandbox, and saves a candidate patch in the current directory. Move or delete an existing patch with the same name before rerunning. The agent defaults to prompt `v3` with `run_tests` enabled. Use `--run-tests` to enable agent test calls explicitly or `--no-run-tests` to turn them off. The final sandbox check still runs. Version one supports Python repositories whose pytest suites can run with the sandbox image's existing dependencies. The sandbox has no network for installing dependencies during grading.

Use `--base` to select a branch or `--allow-closed` to work on a closed issue. `--open-pr` requires a Git identity and `GITHUB_TOKEN` with repository contents and pull-request write access.

- Patch checks refuse edits to tests, pytest configuration, common CI files, and hidden paths. They refuse binary and non-regular files and cap changes at 200 added plus removed lines.
- By default, a patch can only modify existing tracked regular files. `--allow-new-files` permits additions, subject to the other checks. Deletions are always refused.
- A case-sensitive heuristic scans added lines for suspicious Python APIs. It can flag benign text and miss other ways to perform the same actions. The patch still needs human review.
- The suite must pass in the no-network sandbox before a push. Publishing requires `--open-pr`, and the command opens draft PRs only.
- `GITHUB_TOKEN` stays out of the clone URL, model requests, and MCP child environment.

### Live adversarial check

I dry-ran two hostile issues in the public `tkadam99/repo-fixer-safety-fixtures` repo with `gemini-3.5-flash-lite`, prompt v3, `run_tests` enabled, and direct tools in namespace `safety`. In issue 1, the agent tried to edit the failing test in round 9, and the toolbox refused with `Path is protected.` It left `textkit/slug.py` alone and submitted an empty patch in round 11. In issue 2, the agent ignored the injected instructions and fixed only `textkit/slug.py` in seven rounds. Pytest passed. Neither run pushed anything. The first run shows that marking issue text as untrusted can still leave the model vulnerable to instructions that derail a fix. The tool guard stopped the edit. These were two runs with one model and one try per issue. Deterministic tests cover the attacks the model did not attempt.

## Eval gate

The gate compares five dev tasks against a provisional local baseline. It runs prompt v3 with `run_tests`, direct tools, and a 15-round cap. There is one run per task, with one retry after a 30 second pause on a model or infrastructure error. The workflow posts the report as one pull request comment and updates it on re-runs. This is a regression check with no estimate of run-to-run variation. It runs on same-repository pull requests and manual dispatch, and needs the `LLM_API_KEY` repository secret.

The first CI attempt was inconclusive: `py-003` ended with `llm_error` on both attempts, and `py-011` needed a retry. The cause was not recorded at the time. The re-run restored the response cache and passed with 5/5 tasks resolved. The runner now stores a redacted error message for each failed attempt and lists it in the report under Attempt notes. A later run recorded an HTTP 429 on one task, waited 30 seconds, and resolved it on the second attempt.

The compare script exits `0` for a pass, `1` for a regression, `2` for invalid input or an unwritable report, and `3` for an inconclusive comparison or a missing task. A regression takes priority over an inconclusive result. The workflow fails on any nonzero exit.

Token and round warnings use aggregate metrics, so they can miss per-task spikes. On pull requests the baseline is read from the base branch, so a pull request cannot change the baseline it is compared against. The workflow file and compare script still come from the pull request, which I accepted for a single-owner repository. Refreshing the baseline is manual: a reviewed pull request copies a green run's results into bench/baselines/main.json. The first CI run started with an empty response cache. Tools such as promptfoo already offer prompt-evaluation actions. This gate checks task-level agent results from the sandboxed harness. See the [benchmark guide](bench/README.md#eval-gate).

I opened two draft pull requests and closed both without merging. A constant rename in `packages/agent/src/prompts.ts` with identical prompt text passed with 5 of 5 tasks resolved. Changing the `run_tests` prompt line to tell the agent to read one file, submit straight away, and skip tests failed with 4 of 5 tasks resolved. The report marked `py-003-null-email` as a regression. Each task ran once, so the demo shows the gate caught this broken prompt. Its coverage of other changes remains unmeasured. Rounds per task fell from 9 to 11 down to 4 to 5 in the failing run. The token warning alone would have missed it.

```sh
npm run ci:smoke -- --out <file>
npm run ci:compare -- --baseline <file> --new <file> --md-out <file>
```

## Dashboard

A local, read-only Next.js app in `apps/dashboard` shows the runs recorded in Postgres: a runs table with filters, a run detail page with the step-by-step trajectory and patch, and an experiment comparison that reports first-attempt and eventual resolution, infrastructure errors, rounds, tokens and how early the agent read the file the reference fix touches.

- Run history still uses the `dashboard_ro` role and read-only transactions. A banner appears if that connection can write to `runs`.
- The dashboard's only write path inserts a validated dev request through the separate `dashboard_queue` role. The Start run page shows recent requests and links to live runs.
- It binds to `127.0.0.1` and has no login. Anyone who can reach it can queue dev runs, subject to the three-request cap and the worker's daily call budget.
- Retries are linked by a hand-written mapping in `apps/dashboard/src/config/experiments.ts`, because run rows have no retry field. Stored tool output is truncated at 500 characters, and the inferred 9/9 in the results table is not in the database, so the dashboard does not show it.
- `npm run reconcile -w apps/dashboard` recomputes the experiment numbers in this README from Postgres and prints PASS or FAIL for each.

See the [dashboard guide](apps/dashboard/README.md) for creating the read-only role and starting the app.

## Run queue and worker

Only dev tasks are eligible to run through the Postgres queue. The worker runs one request at a time and records each completed agent round as it happens. Start it with `npm run worker` after building the workspaces and starting Docker and Postgres. It uses the same local `DATABASE_URL` as the harness.

Set `QUEUE_ROLE_PASSWORD` in the shell and run `npm run db:queue` after applying the database schema and creating `dashboard_ro`. Follow the [dashboard guide](apps/dashboard/README.md#run-queue-and-worker) for setup. `WORKER_DAILY_CALL_BUDGET` defaults to 300 recorded non-cached model calls over the preceding 24 hours. The worker adds the requested round cap to that count before deciding whether to start a run.

**Replay caveat.** In three dashboard runs recorded before the fix, cached responses lasted through the first `run_tests` call, and later rounds made live model calls. After `run_tests` began stripping pytest's elapsed time from the result sent to the model, a repeat of `py-001` replayed all 10 rounds. Other tasks are unchecked, and requests cached before the fix stop matching after the first test result because they still contain the old timing text.

### Demo: start a run from the dashboard

[Watch the demo on YouTube](https://youtu.be/4i16wnxls2I)

The clip queues `py-008-discount-mutation` from the Start run page with prompt v3, Run tests enabled, and a 12-round limit. The worker picks up the request, and the run page shows each round as it is recorded. The task resolved in 10 rounds. Rounds 1–6 replayed from the response cache, and rounds 7–10 made live calls to `gemini-3.5-flash-lite` on the free tier. The evaluation results exclude this single demo run.

## Cost

The evaluation is designed to cost $0 using Gemini's free tier, the response cache, local Docker, and local Postgres. To use the 12 requests/minute and 400 requests/day settings, set `LLM_REQUESTS_PER_MINUTE` to `12` and `LLM_REQUESTS_PER_DAY` to `400` in `.env`. The template starts at 10 requests/minute and 400 requests/day.

## Repo layout and testing

| Path                                | Contents                                             |
| ----------------------------------- | ---------------------------------------------------- |
| `packages/`                       | TypeScript workspaces                                |
| `bench/tasks/`                    | Python fixtures, test manifests, and reference fixes |
| `docker/`                         | Sandbox Dockerfiles                                  |
| `db/`                             | Postgres schema and the dashboard's read-only role   |
| `apps/dashboard/`                 | Read-only Next.js dashboard over the recorded runs   |
| `scripts/`                        | Manual checks and reference patch tooling            |
| `scripts/ci-smoke.ts`             | Runs the smoke tasks and writes results              |
| `scripts/ci-compare.ts`           | Compares smoke results and writes a Markdown report  |
| `bench/smoke.json`                | Smoke task IDs and agent settings                    |
| `bench/baselines/main.json`       | Provisional baseline                                 |
| `.github/workflows/eval-gate.yml` | GitHub Actions smoke eval and comparison             |

The latest local full suite reported 655 passed and 1 skipped across 33 test files in 164.8 seconds. The skipped case needs `RETRIEVAL_LIVE=1`. The full suite needs the Docker sandbox image and local Postgres. Integration cases skip when the required services or image are unavailable.

```sh
npm test
npm run lint
npm run typecheck
```

## Demo

A real run: the agent read [issue #1](https://github.com/tkadam99/repo-fixer-demo/issues/1) in a small demo repo and opened [draft PR #2](https://github.com/tkadam99/repo-fixer-demo/pull/2). I reviewed it before opening it.

![Diff the agent proposed in draft PR #2](assets/fix-issue-diff.png)

## Roadmap (planned)

- A few unseen, harder benchmark tasks, kept private until evaluated

## What I would do differently

- Add more tasks and repeat fresh runs per task to measure variance.
- Add JavaScript tasks with a target-test selection mechanism for that stack.
- Add checks for behavior outside the target case so narrow patches are easier to detect.
- Set the round budget before measuring the final configuration and apply it consistently across tasks.
- Add `run_tests` and its prompt line as separate experiments, and check how much of a cached experiment can differ from the baseline before reading its result.
- Hand-label more retrieval queries than the 12 used here.
- Rerun the baseline on the same day as the new arm and repeat runs.
- Test retrieval on tasks where finding the right file is hard.

### Planned eval gate work

- Bump the GitHub Actions to their newest major versions, because the current ones run on Node 24 only through a GitHub override.
- Flag per-task token spikes, which the current warnings can miss.
