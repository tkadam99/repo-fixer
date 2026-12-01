import pytest

from src.notes import add_note


def test_append_updates_supplied_list():
    notes = ["packed"]
    result = add_note("shipped", notes)

    assert result is notes
    assert notes == ["packed", "shipped"]


def test_note_is_stripped():
    assert add_note("  ready  ", []) == ["ready"]


@pytest.mark.parametrize("text", ["", "   "])
def test_empty_note_is_rejected(text):
    notes = ["packed"]
    with pytest.raises(ValueError, match="^note must not be empty$"):
        add_note(text, notes)
    assert notes == ["packed"]


def test_separate_calls_do_not_share_notes():
    add_note("first")
    result = add_note("second")

    assert result == ["second"]
