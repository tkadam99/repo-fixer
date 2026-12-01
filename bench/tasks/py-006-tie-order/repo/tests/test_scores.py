import pytest

from src.scores import rank_players, top_n, total_points


def test_ranks_highest_points_first():
    scores = [("amy", 40), ("zoe", 90), ("bob", 12)]

    assert rank_players(scores) == ["zoe", "amy", "bob"]


def test_rejects_negative_points():
    scores = [("amy", 40), ("zoe", 90), ("bob", -1)]

    with pytest.raises(ValueError, match="^points must not be negative$"):
        rank_players(scores)


def test_top_n_takes_ranked_names():
    scores = [("bob", 12), ("amy", 40), ("zoe", 90)]

    assert top_n(scores, 2) == ["zoe", "amy"]
    assert top_n(scores, 0) == []


def test_total_points():
    assert total_points([("amy", 40), ("zoe", 90), ("bob", 12)]) == 142


def test_ties_are_ordered_alphabetically():
    assert rank_players([("zoe", 5), ("amy", 5), ("bob", 5)]) == [
        "amy",
        "bob",
        "zoe",
    ]
