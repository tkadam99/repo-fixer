import pytest

from src.grades import average, highest, lowest, total


def test_average_with_a_whole_result():
    assert average([80, 90, 100]) == 90.0


def test_average_rejects_an_empty_list():
    with pytest.raises(ValueError, match="^no scores$"):
        average([])


def test_total_scores():
    assert total([60, 70, 80]) == 210


def test_highest_score():
    assert highest([80, 60, 70]) == 80


def test_lowest_score():
    assert lowest([90, 100, 80]) == 80


def test_average_keeps_the_fraction():
    assert average([1, 2]) == 1.5
