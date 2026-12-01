from typing import overload


def _clean_text(text: str) -> str:
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("note must not be empty")
    return cleaned


@overload
def add_note(
    text: str,
    notes: None = None,
) -> list[str]: ...


@overload
def add_note(
    text: str,
    notes: list[str],
) -> list[str]: ...


def add_note(text, notes=[]):
    cleaned = _clean_text(text)

    if notes is None:
        notes = []

    notes.append(cleaned)
    return notes
