# py-004-adjacent-slots

## The mini-project

The code represents calendar slots as minute ranges. A scheduler can book or cancel slots, list conflicts, and find free time within a day. The formatting helpers display times as `HH:MM`.

- `src/__init__.py` marks `src` as a Python package.
- `src/slots.py` defines and validates slots, computes durations, and checks overlap and containment.
- `src/scheduler.py` stores bookings and finds conflicts and gaps.
- `src/formatting.py` turns minute counts and slots into display strings.

## The seeded bug

In `src/slots.py`, the injection changed `overlaps` from the `+` line to the `-` line in `reference.patch`.

```diff
-    return a.start <= b.end and b.start <= a.end
+    return a.start < b.end and b.start < a.end
```

It is easy to count an equal endpoint as shared time when choosing the interval comparison.

## The symptom

`test_back_to_back_booking_is_allowed` expects bookings at 9:00-10:00, 10:00-11:00, and 8:00-9:00 to be accepted. The second call to `book` returns `False`, so the test stops before checking the third.

`issue.md` tells the agent that the second meeting was rejected even though it started when the first meeting ended.

## Why only one test fails

- `test_duration` and both `test_invalid_slot` cases check the slot itself without comparing two bookings.
- `test_partial_overlap`, `test_nested_slots_overlap`, and `test_identical_slots_overlap` use slots that share actual time. Both versions report a conflict.
- `test_separate_slots` leaves a 30-minute gap, so both versions report no overlap.
- `test_contains` calls the separate containment check. `test_formatting` only checks display strings.
- `test_book_separate_slot` uses a 30-minute gap. `test_book_conflicting_slot` uses a real overlap.
- `test_conflicts` places the existing bookings apart. The query overlaps two and has a gap before the third.
- `test_cancel` books a single slot and removes it by equality.
- `test_free_slots` books slots separated by gaps. The gap calculation sorts and clips bookings without calling the overlap helper.

## Difficulty

Medium. Follow the failing assertion into `Scheduler.book`, then `Scheduler.conflicts` in `scheduler.py`, and finally `overlaps` in `slots.py`. The path is three calls across two source files.

## Narrow fixes that would also pass

Filter out both directions of endpoint equality in `Scheduler.conflicts` before calling `overlaps`. This would make both touching bookings pass while direct calls to `overlaps` would still give the wrong answer for touching slots.

## Validation record

15 tests total, including both invalid-slot cases. With the bug, 1 failed and 14 passed. With the reference patch, all 15 passed.
