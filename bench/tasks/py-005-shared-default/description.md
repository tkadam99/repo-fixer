# py-005-shared-default

## The mini-project

The code adds notes to an order and rejects blank notes. It also counts, sorts, and formats notes for display.

- `src/__init__.py` marks `src` as a Python package.
- `src/notes.py` strips, validates, and appends a note.
- `src/summary.py` counts notes, finds the longest, and sorts by length and text.
- `src/format.py` renders numbered notes and a one-line summary.

## The seeded bug

The planned injection changes the implementation signature of `add_note` in `src/notes.py`.

```diff
-def add_note(text, notes=[]):
+def add_note(text, notes=None):
```

A list literal in a Python signature looks like it will create an empty list on each call, but Python creates it when defining the function.

## The symptom

`test_separate_calls_do_not_share_notes` adds `"first"` and `"second"` in separate calls without a list. It expects the second result to be `["second"]`. The planned bug would return `["first", "second"]` on the second call.

`issue.md` says that a note from the first order appears in the second order.

## Why only one test fails

- `test_append_updates_supplied_list` and `test_note_is_stripped` pass explicit lists.
- Both cases of `test_empty_note_is_rejected` pass explicit lists and check they stay unchanged.
- `test_counts_notes`, `test_finds_longest_note`, `test_sorts_by_length_then_text`, `test_renders_numbered_notes`, and `test_renders_summary_on_one_line` build their inputs by hand.

Only the target omits the list. Each test uses its own inputs.

## Difficulty

Easy. The target calls `add_note` directly. The implementation is one hop from the test, and its signature is in the same file as its body.

## Narrow fixes that would also pass

A special case for the exact `"first"` then `"second"` inputs could force a fresh list for that pair and leave other omitted-list calls broken. Copying every supplied list would fail `test_append_updates_supplied_list`, which checks both object identity and the updated contents.

## Validation record

10 tests total. The correct version passed all 10 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
