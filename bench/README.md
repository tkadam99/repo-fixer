# Benchmarks

## Known limits

- The Python tasks disable `conftest.py` loading with `--noconftest` and restore `tests/` and `pytest.ini` before running pytest. This blocks the force-pass hook and config changes that can deselect the target test.
- A source patch can still detect pytest and change its behavior under test.
- A narrow fix and a root-cause fix can both pass the same suite.
- JavaScript tasks need a different mechanism for selecting the target test.
