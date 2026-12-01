# py-010-window-range

## The mini-project

The code builds consecutive windows and calculates moving sums, averages, and maxima. It also checks whether moving averages rise strictly and flattens supplied windows.

- `src/__init__.py` marks `src` as a Python package.
- `src/windows.py` counts windows, validates sizes, and slices the input.
- `src/stats.py` calculates one statistic for each window.
- `src/trend.py` compares successive moving averages and flattens windows.

## The seeded bug

The planned injection changes one line in `is_rising` in `src/trend.py`.

```diff
-        current >= previous
+        current > previous
```

Confusing a series that never decreases with one that rises at every step makes a flat stretch look like a rise.

## The symptom

`test_flat_stretch_is_not_rising` checks `is_rising([1, 2, 2, 3], 1)` and expects `False`. The planned bug would return `True` because it accepts the two adjacent averages of 2.

`issue.md` says the readings were reported as rising even though they level off in the middle.

## Why only one test fails

- `test_sliding_windows_returns_consecutive_pairs`, `test_window_the_size_of_the_input_contains_every_value`, and `test_size_one_returns_a_window_for_each_value` call the window helper directly.
- `test_size_must_be_positive` and `test_size_cannot_exceed_data_length` check validation in the window helper.
- `test_moving_statistics` calculates moving sums, averages, and maxima without classifying the trend.
- `test_rising_series_is_rising` produces averages `[1.0, 2.0, 4.0, 7.0]`. All three pairs increase.
- `test_falling_series_is_not_rising` produces averages `[5.0, 4.0, 2.0]`. Both pairs decrease.
- `test_single_window_is_rising` produces one average, `[2.0]`, so there are no pairs to compare.
- `test_flatten_preserves_value_order` supplies its windows directly.

Only the target produces equal consecutive averages.

## Difficulty

Easy. The target calls `is_rising` directly. The function gets its averages from `stats.py` and compares them in `trend.py`.

## Narrow fixes that would also pass

A special case for the target readings inside `is_rising` could pass while leaving other flat stretches broken. Special-casing equal neighbours in a caller would leave the target failing because it calls `is_rising` directly.

## Validation record

11 tests total. The correct version passed all 11 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
