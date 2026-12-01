# py-009-average-division

## The mini-project

The code calculates score statistics and assigns letter grades. It also builds a class summary and renders a report in name order.

- `src/__init__.py` marks `src` as a Python package.
- `src/grades.py` calculates the total, average, highest score, and lowest score.
- `src/report.py` assigns letter grades, builds class summaries, and finds the student with the highest average.
- `src/format.py` displays averages to one decimal place and renders the report.

## The seeded bug

The planned injection changes one line in `average` in `src/grades.py`.

```diff
-    return total(scores) // len(scores)
+    return total(scores) / len(scores)
```

The two operators give the same numeric result when the average is a whole number, so examples with whole averages can hide the mistake.

## The symptom

`test_average_keeps_the_fraction` expects `average([1, 2])` to return `1.5`. The planned change would return `1`.

`issue.md` says the average of 1 and 2 was shown as 1.0 instead of 1.5.

## Why only one test fails

- `test_average_with_a_whole_result` uses `[80, 90, 100]`, whose average is 90. The test checks numeric equality, so 90 and 90.0 compare equal.
- `test_average_rejects_an_empty_list` raises before either version calculates a mean.
- `test_total_scores`, `test_highest_score`, and `test_lowest_score` call other helpers. Their input averages are 70, 70, and 90.
- `test_letter_grade_thresholds` passes numbers directly to `letter_grade`.
- `test_class_summary_reports_averages_and_letters`, `test_best_student_has_the_highest_average`, and `test_render_report_sorts_names_and_formats_averages` use score lists with averages of 70 or 90. Formatting either result still produces one decimal place.

Only the target uses a nonempty score list with a fractional average.

## Difficulty

Easy. The target calls `average` directly, and the calculation is one line in that function.

## Narrow fixes that would also pass

Special-casing `[1, 2]` inside `average` would pass the suite while leaving other fractional averages broken. A change limited to the report or formatting callers would leave the direct call in the target failing.

## Validation record

10 tests total. The correct version passed all 10 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
