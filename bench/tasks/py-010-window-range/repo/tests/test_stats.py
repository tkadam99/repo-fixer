from src.stats import moving_average, moving_max, moving_sum


def test_moving_statistics():
    values = [4, 1, 8, 2]

    assert moving_sum(values, 2) == [5, 9, 10]
    assert moving_average(values, 2) == [2.5, 4.5, 5.0]
    assert moving_max(values, 2) == [4, 8, 8]
