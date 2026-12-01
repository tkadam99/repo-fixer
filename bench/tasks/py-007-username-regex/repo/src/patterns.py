import re


USERNAME_PATTERN = re.compile(r"[a-z][a-z0-9_]{2,15}")

EMAIL_PATTERN = re.compile(
    r"[a-zA-Z0-9._%+-]+"
    r"@"
    r"[a-zA-Z0-9-]+"
    r"(?:\.[a-zA-Z0-9-]+)+"
)


def matches_username(value: str) -> bool:
    return USERNAME_PATTERN.match(value) is not None


def matches_email(value: str) -> bool:
    return EMAIL_PATTERN.fullmatch(value) is not None
