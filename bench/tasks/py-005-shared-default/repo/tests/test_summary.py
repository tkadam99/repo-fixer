from src.format import render_notes, render_summary
from src.summary import longest_note, note_count, sort_notes


def test_counts_notes():
    assert note_count(["packed", "shipped"]) == 2
    assert note_count([]) == 0


def test_finds_longest_note():
    assert longest_note(["paid", "delivered", "packed"]) == "delivered"
    assert longest_note([]) == ""


def test_sorts_by_length_then_text():
    notes = ["shipped", "sent", "paid", "ok"]

    assert sort_notes(notes) == ["ok", "paid", "sent", "shipped"]
    assert notes == ["shipped", "sent", "paid", "ok"]


def test_renders_numbered_notes():
    assert render_notes(["packed", "shipped"]) == "1. packed\n2. shipped"
    assert render_notes([]) == ""


def test_renders_summary_on_one_line():
    assert render_summary(["paid", "left\nat door"]) == "2 notes; longest: left at door"
    assert render_summary(["packed"]) == "1 note; longest: packed"
    assert render_summary([]) == "0 notes; no longest note"
