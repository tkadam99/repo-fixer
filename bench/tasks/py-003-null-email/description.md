# py-003-null-email

## The mini-project

The code cleans names, cities, and emails from customer records. It can filter empty records, deduplicate by nonempty email, and report record counts and cities.

- `src/__init__.py` marks `src` as a Python package.
- `src/text.py` cleans whitespace, capitalizes words, and normalizes email addresses.
- `src/records.py` cleans individual records and batches and deduplicates by email.
- `src/report.py` counts records and records with email, and lists distinct nonempty cities in sorted order.

## The seeded bug

In `src/text.py`, the injection changed `clean_text` from the `+` line to the `-` line in `reference.patch`.

```diff
-    return " ".join(value.split())
+    return "" if value is None else " ".join(value.split())
```

Code tested with strings and missing keys can still fail when an export provides a key with a null value.

## The symptom

`test_null_email_is_blank` passes a record with `email=None` and expects its cleaned email to be `""`. The call raises `AttributeError` when `clean_text` tries to split `None`.

`issue.md` tells the agent that cleanup stops at a CRM record with a null email, where the user expected a blank email and the rest of the batch to continue.

## Why only one test fails

- `test_clean_text` and `test_title_case` pass strings, so splitting works.
- `test_normalize_email`, `test_normalize_blank_email`, and `test_invalid_email` call the email normalizer directly with strings.
- `test_clean_record_fills_missing_fields` omits keys. `record.get` supplies `""` for each omitted field.
- `test_clean_records_skips_records_without_name_or_email` uses strings or missing keys, so both records reach the filter.
- `test_dedupe_by_email_keeps_first_record` checks records with string emails and never calls `clean_text`.
- `test_summarize_counts_records_and_sorts_cities` passes string fields directly to the summary function.

## Difficulty

Easy. The failing test calls `clean_record` in `records.py`, which passes the value to `clean_text` in `text.py`. The path is two calls across two source files.

## Narrow fixes that would also pass

In `clean_record`, replace `None` with `""` only for the email field before calling `clean_text`. This would handle the target case while `clean_text(None)` and other null fields still raise.

## Validation record

10 tests total. With the bug, 1 failed and 9 passed. With the reference patch, all 10 passed.
