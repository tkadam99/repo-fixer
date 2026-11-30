from collections.abc import Iterable, Mapping
from typing import cast

from .text import clean_text, normalize_email, title_case


FIELDS = ("name", "email", "city")


def clean_record(record: Mapping[str, object]) -> dict[str, str]:
    cleaned = {}
    for field in FIELDS:
        value = clean_text(cast(str | None, record.get(field, "")))
        cleaned[field] = normalize_email(value) if field == "email" else title_case(value)
    return cleaned


def clean_records(records: Iterable[Mapping[str, object]]) -> list[dict[str, str]]:
    cleaned = (clean_record(record) for record in records)
    return [record for record in cleaned if record["name"] or record["email"]]


def dedupe_by_email(records: Iterable[dict[str, str]]) -> list[dict[str, str]]:
    seen = set()
    unique = []
    for record in records:
        email = record.get("email", "")
        if email:
            if email in seen:
                continue
            seen.add(email)
        unique.append(record)
    return unique
