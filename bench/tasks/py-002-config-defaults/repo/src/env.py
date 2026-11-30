from collections.abc import Mapping


def parse_bool(text: str) -> bool:
    value = text.strip().lower()
    if value in {"1", "true", "yes"}:
        return True
    if value in {"0", "false", "no"}:
        return False
    raise ValueError(f"invalid boolean: {text!r}")


def parse_int(text: str) -> int:
    return int(text, 10)


def config_from_env(environ: Mapping[str, str]) -> dict:
    parsers = {
        "APP_HOST": ("host", str),
        "APP_PORT": ("port", parse_int),
        "APP_RETRIES": ("retries", parse_int),
        "APP_TIMEOUT": ("timeout", parse_int),
        "APP_DEBUG": ("debug", parse_bool),
    }
    return {
        field: parse(environ[name])
        for name, (field, parse) in parsers.items()
        if name in environ
    }
