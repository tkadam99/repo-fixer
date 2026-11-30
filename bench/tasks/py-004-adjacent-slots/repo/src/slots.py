from dataclasses import dataclass


@dataclass(frozen=True)
class Slot:
    start: int
    end: int

    def __post_init__(self):
        if self.start >= self.end:
            raise ValueError("start must be before end")

    @property
    def duration(self) -> int:
        return self.end - self.start


def overlaps(a: Slot, b: Slot) -> bool:
    return a.start <= b.end and b.start <= a.end


def contains(outer: Slot, inner: Slot) -> bool:
    return outer.start <= inner.start and inner.end <= outer.end
