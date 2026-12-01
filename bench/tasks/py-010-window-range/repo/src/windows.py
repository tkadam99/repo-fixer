from typing import TypeVar


Value = TypeVar("Value")


def window_count(length: int, size: int) -> int:
    return length - size + 1


def sliding_windows(values: list[Value], size: int) -> list[list[Value]]:
    if size < 1:
        raise ValueError("size must be positive")
    if size > len(values):
        raise ValueError("size is larger than the data")

    return [values[start:start + size] for start in range(window_count(len(values), size))]
