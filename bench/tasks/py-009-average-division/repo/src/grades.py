Score = int | float


def total(scores: list[Score]) -> Score:
    return sum(scores)


def average(scores: list[Score]) -> float:
    if not scores:
        raise ValueError("no scores")

    return total(scores) // len(scores)


def highest(scores: list[Score]) -> Score:
    return max(scores)


def lowest(scores: list[Score]) -> Score:
    return min(scores)
