from typing import TypeVar

from .stats import Number, moving_average


Value = TypeVar("Value")


def is_rising(values: list[Number], size: int) -> bool:
    averages = moving_average(values, size)
    return all(
        current >= previous
        for previous, current in zip(averages, averages[1:])
    )


def flatten(windows: list[list[Value]]) -> list[Value]:
    return [value for window in windows for value in window]
