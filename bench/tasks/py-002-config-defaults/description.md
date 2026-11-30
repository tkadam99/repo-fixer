# py-002-config-defaults

## The mini-project

The code turns a mapping into a validated, frozen configuration. It also parses supported environment variables into a mapping with typed values.

- `src/__init__.py` marks `src` as a Python package.
- `src/defaults.py` defines the default values and field order.
- `src/env.py` parses individual values and maps supported `APP_` variables to fields.
- `src/loader.py` rejects unknown keys, looks up values, and builds the configuration.
- `src/models.py` defines the frozen `Config` dataclass.
- `src/validate.py` checks the port, retries, timeout, and host.

## The seeded bug

In `src/loader.py`, the injection changed `_lookup` from the `+` line to the `-` line in `reference.patch`.

```diff
-    return raw.get(key) or DEFAULTS[key]
+    return raw.get(key, DEFAULTS[key])
```

Using `or` as a fallback is concise, but it treats an explicit zero like a missing value.

## The symptom

`test_zero_retries_is_kept` passes `{"retries": 0}` and expects `Config.retries` to be zero. The test fails because the configuration contains `3`.

`issue.md` tells the agent that setting retries to zero still gives three retries while the host and timeout overrides take effect.

## Why only one test fails

- `test_empty_config` supplies no keys, so both versions return all defaults.
- `test_config_overrides` supplies a nonempty host and positive port and timeout. Those values survive the fallback.
- `test_unknown_key` rejects `region` before `_lookup` runs.
- `test_port_out_of_range` uses `70000`, which survives lookup and fails validation.
- `test_negative_retries` and `test_negative_timeout` use `-1` and `-5`. Both are truthy, so validation still sees and rejects them.
- `test_parse_bool`, `test_parse_int`, and `test_config_from_env` exercise the environment parser without calling the loader.

## Difficulty

Medium. The test calls `load_config`, which calls `_lookup` in `loader.py`. `defaults.py` explains where `3` comes from, and `validate.py` confirms that zero retries are allowed.

## Narrow fixes that would also pass

Special-case a zero value for the `retries` key in `_lookup`. This would pass the suite while leaving the truthiness-based fallback for every other field.

## Validation record

10 tests total. With the bug, 1 failed and 9 passed. With the reference patch, all 10 passed.
