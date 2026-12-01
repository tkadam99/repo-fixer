from collections.abc import Iterable, Sequence

from .summary import longest_note, note_count


def _render_numbered_note(number: int, text: str) -> str:
    return f"{number}. {text}"


def render_notes(notes: Iterable[str]) -> str:
    lines = (
        _render_numbered_note(number, text)
        for number, text in enumerate(notes, start=1)
    )
    return "\n".join(lines)


def _count_label(count: int) -> str:
    noun = "note" if count == 1 else "notes"
    return f"{count} {noun}"


def _single_line(text: str) -> str:
    return " ".join(text.splitlines())


def _longest_label(text: str) -> str:
    if not text:
        return "no longest note"

    return f"longest: {_single_line(text)}"


def render_summary(notes: Sequence[str]) -> str:
    count = note_count(notes)
    longest = longest_note(notes)

    parts = (
        _count_label(count),
        _longest_label(longest),
    )
    return "; ".join(parts)
