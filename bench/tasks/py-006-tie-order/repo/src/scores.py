Score = tuple[str, int]


def sort_key(score: Score) -> tuple[int, str]:
    name, points = score

    if points < 0:
        raise ValueError("points must not be negative")

    return -points


def rank_players(scores: list[Score]) -> list[str]:
    ranked_scores = sorted(
        scores,
        key=sort_key,
    )
    return [name for name, _ in ranked_scores]


def top_n(scores: list[Score], n: int) -> list[str]:
    names = rank_players(scores)
    return names[:n]


def total_points(scores: list[Score]) -> int:
    return sum(
        points
        for _, points in scores
    )
