from src.stats import average_points, best_player
from src.table import format_row, render_table


def test_formats_a_row():
    assert format_row(1, "Ada", 90) == "1. Ada - 90"


def test_renders_rows_in_rank_order():
    scores = [("Amy", 40), ("Zoe", 90), ("Bob", 20)]

    assert render_table(scores) == "1. Zoe - 90\n2. Amy - 40\n3. Bob - 20"


def test_calculates_average_points():
    assert average_points([("Amy", 40), ("Zoe", 90), ("Bob", 20)]) == 50.0


def test_empty_average_is_zero():
    assert average_points([]) == 0.0


def test_best_player_has_most_points():
    scores = [("Bob", 20), ("Amy", 40), ("Zoe", 90)]

    assert best_player(scores) == "Zoe"
