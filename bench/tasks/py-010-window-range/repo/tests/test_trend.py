from src.trend import flatten, is_rising


def test_rising_series_is_rising():
    assert is_rising([1, 2, 4, 7], 1) is True


def test_falling_series_is_not_rising():
    assert is_rising([5, 4, 2], 1) is False


def test_single_window_is_rising():
    assert is_rising([1, 2, 3], 3) is True


def test_flatten_preserves_value_order():
    assert flatten([[1, 2], [3]]) == [1, 2, 3]


def test_flat_stretch_is_not_rising():
    assert is_rising([1, 2, 2, 3], 1) is False
