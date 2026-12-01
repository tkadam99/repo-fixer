from collections.abc import Iterable, Sequence


def note_count(notes: Sequence[str]) -> int:
    return len(notes)


def longest_note(notes: Iterable[str]) -> str:
    longest = ""
    longest_length = 0

    for note in notes:
        length = len(note)
        if length > longest_length:
            longest = note
            longest_length = length

    return longest


def _length_then_text(note: str) -> tuple[int, str]:
    return len(note), note


def sort_notes(notes: Iterable[str]) -> list[str]:
    return sorted(
        notes,
        key=_length_then_text,
    )
