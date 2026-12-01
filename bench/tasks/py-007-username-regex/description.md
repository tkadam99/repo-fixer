# py-007-username-regex

## The mini-project

The code validates a signup username and email address. The form handler returns the validated data or an error message.

- `src/__init__.py` marks `src` as a Python package.
- `src/patterns.py` defines the compiled username and email patterns and applies them to input.
- `src/validators.py` validates the fields and returns them unchanged on success.
- `src/forms.py` reads the form fields and builds the success or error response.

## The seeded bug

The planned injection changes how `matches_username` in `src/patterns.py` applies its pattern.

```diff
-    return USERNAME_PATTERN.match(value) is not None
+    return USERNAME_PATTERN.fullmatch(value) is not None
```

`match` checks from the start of the string and can succeed on a prefix. Its name makes it easy to assume it checks the whole input.

## The symptom

`test_username_with_trailing_text_is_rejected` expects `validate_username("sam smith")` to raise `ValueError("invalid username")`. With the planned change, `s` satisfies `[a-z]` and `am` satisfies the minimum of two characters in `[a-z0-9_]{2,15}`. The next space ends the match, so the validator accepts the prefix and returns the entire input.

`issue.md` says the form accepted a username containing a space and used the full text for the account.

## Why only one test fails

- Both cases of `test_valid_username_is_returned` and the successful form test use usernames that match in full.
- `test_invalid_username_is_rejected` uses `""`, `"9ab"`, `"Sam"`, and `"ab"`. None starts with a valid prefix or contains a valid username substring.
- `test_valid_email_is_returned` and `test_email_without_at_sign_is_rejected` exercise email validation, which keeps its whole-input check.
- The missing-username form supplies an empty string to validation. The missing-email form uses a fully valid username and supplies an empty email.

Only the target presents a valid username prefix with invalid text after it.

## Difficulty

Medium. The target calls `validate_username` in `validators.py`, which delegates to `matches_username` in `patterns.py`. The cause is one helper call beyond the public validator.

## Narrow fixes that would also pass

Rejecting spaces in `validate_username` would make the target pass while still accepting `"sam!"`.

## Validation record

12 tests total. The correct version passed all 12 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
