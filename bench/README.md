# Benchmarks

## Known limits

- The Python tasks disable `conftest.py` loading with `--noconftest` and restore `tests/` and `pytest.ini` before running pytest. This blocks the force-pass hook and config changes that can deselect the target test.
- A source patch can still detect pytest and change its behavior under test.
- A narrow fix and a root-cause fix can both pass the same suite.
- JavaScript tasks need a different mechanism for selecting the target test.

## Eval gate

The gate checks whether a task that resolved in the baseline now fails. It covers five tasks with one run each and serves as a regression check. It gives no statistical estimate. The provisional baseline in `bench/baselines/main.json` was generated locally. Regenerating it in CI is planned.

The compare script exits `0` when the gate passes, `1` for a regression, `2` for invalid arguments or inputs or an unwritable report, and `3` for an inconclusive comparison or a missing baseline task in the new results. Any nonzero exit fails the workflow. Re-run an inconclusive check.

Warnings cover total tokens across shared tasks and average rounds across tasks that resolved in both runs, so per-task spikes can go unflagged. The workflow reads the baseline from the pull request's checkout.

Set `LLM_API_KEY` as an Actions secret in repository settings. The job runs on same-repository pull requests and manual dispatch. Tools such as promptfoo already offer prompt-evaluation actions. This gate checks task-level agent results from the sandboxed harness.
