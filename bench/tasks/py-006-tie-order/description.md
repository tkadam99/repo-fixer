# py-006-tie-order

## The mini-project

The code ranks players by their points and orders equal scores by name without regard to case. It also renders a numbered leaderboard and calculates basic score statistics.

- `src/__init__.py` marks `src` as a Python package.
- `src/scores.py` validates points during ranking, orders players, and provides the top names and points total.
- `src/table.py` pairs ranked names with points and formats one numbered row per entry.
- `src/stats.py` calculates the average and finds the first ranked name.

## The seeded bug

The planned injection drops the name from the tuple returned by `sort_key` in `src/scores.py`.

```diff
-    return (-points,)
+    return -points, name.casefold()
```

Sorting by points alone can look correct on data where every score differs. Python's sort is stable, so equal keys keep their input order and equal scores already entered alphabetically still appear correct.

## The symptom

`test_ties_are_ordered_alphabetically` enters `zoe`, `amy`, and `bob` with five points each. It expects `["amy", "bob", "zoe"]`. The planned bug would leave them in the original order.

`issue.md` says that players with the same points appeared in entry order even though the user expected an alphabetical list.

## Why only one test fails

- `test_ranks_highest_points_first`, `test_top_n_takes_ranked_names`, `test_renders_rows_in_rank_order`, and `test_best_player_has_most_points` use distinct scores. Descending score order differs from alphabetical order in every case.
- `test_rejects_negative_points` uses distinct scores and still raises during ranking.
- `test_total_points`, `test_calculates_average_points`, and `test_empty_average_is_zero` perform arithmetic without ranking.
- `test_formats_a_row` formats one entry without ranking.

Only the target passes equal scores to ranking, in nonalphabetical order.

## Difficulty

Easy. The target calls `rank_players` directly. Its `sorted` call points to `sort_key` in the same file.

## Narrow fixes that would also pass

Inside `rank_players`, presort the input by raw name before the stable points sort. That handles the target's lowercase names, though mixed-case names can still come out in the wrong order. Presorting only in a caller such as `render_table` would leave the direct call in the target broken.

## Validation record

10 tests total. The correct version passed all 10 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
