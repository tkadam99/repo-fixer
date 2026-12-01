from .windows import sliding_windows


Number = int | float


def moving_sum(values: list[Number], size: int) -> list[Number]:
    return [sum(window) for window in sliding_windows(values, size)]


def moving_average(values: list[Number], size: int) -> list[float]:
    return [
        sum(window) / len(window)
        for window in sliding_windows(values, size)
    ]


def moving_max(values: list[Number], size: int) -> list[Number]:
    return [max(window) for window in sliding_windows(values, size)]
