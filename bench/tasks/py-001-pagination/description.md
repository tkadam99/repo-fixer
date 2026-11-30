# py-001-pagination

## The mini-project

The code splits a sequence into numbered pages starting at 1. It counts pages, returns items for a requested page, checks whether another page exists, and formats the displayed item range.

- `src/pagination.py` contains the page count, slicing, next-page check, and range label.

## The seeded bug

In `src/pagination.py`, the injection changed `page_count` from the `+` line to the `-` line in `reference.patch`.

```diff
-    return total_items // per_page
+    return (total_items + per_page - 1) // per_page
```

Plain integer division gives the right count on exact multiples, so the mistake can survive basic tests.

## The symptom

`test_partial_last_page` expects page 3 of five items at two per page to return `[5]`. It fails on that first assertion because `paginate` returns `[]`. The later assertions check the page count, next-page status, and label.

`issue.md` tells the agent the item count, page size, requested page, and unexpected empty result.

## Why only one test fails

- `test_page_count_for_exact_multiple` uses six items at two per page, so division and both next-page checks give the expected answers.
- `test_paginate_first_and_middle_pages` checks pages 1 and 2 of an exact multiple. Both slices are within range.
- `test_empty_list` expects zero pages. Both calculations give zero, so the empty slice, next-page check, and label agree.
- `test_page_outside_range` checks pages 0 and 4. Both are outside the valid range whether the page count is two or three.
- The four `test_invalid_page_size` cases pass `per_page=0`. The validation raises before the division in every helper.

## Difficulty

Easy. The failing test reaches `paginate`, which calls `page_count` in the same source file. The path is two calls through one source file.

## Narrow fixes that would also pass

Return `3` from `page_count` only for five items at two per page. This would fix the target's slice, count, next-page checks, and label while still dropping partial pages at other sizes.

## Validation record

11 tests total, including the parametrized cases. With the bug, 1 failed and 10 passed. With the reference patch, all 11 passed.
