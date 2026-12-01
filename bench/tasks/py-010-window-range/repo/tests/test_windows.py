import pytest

from src.windows import sliding_windows


def test_sliding_windows_returns_consecutive_pairs():
    assert sliding_windows([1, 2, 3, 4], 2) == [[1, 2], [2, 3], [3, 4]]


def test_window_the_size_of_the_input_contains_every_value():
    assert sliding_windows([1, 2, 3, 4], 4) == [[1, 2, 3, 4]]


def test_size_one_returns_a_window_for_each_value():
    assert sliding_windows([1, 2, 3, 4], 1) == [[1], [2], [3], [4]]


def test_size_must_be_positive():
    with pytest.raises(ValueError, match="^size must be positive$"):
        sliding_windows([1, 2], 0)


def test_size_cannot_exceed_data_length():
    with pytest.raises(ValueError, match="^size is larger than the data$"):
        sliding_windows([1, 2], 3)
