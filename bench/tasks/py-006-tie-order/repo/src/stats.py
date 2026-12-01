from .scores import (
    Score,
    rank_players,
    total_points,
)


def average_points(
    scores: list[Score],
) -> float:
    count = len(scores)

    if count == 0:
        return 0.0

    total = total_points(scores)
    return total / count


def best_player(
    scores: list[Score],
) -> str | None:
    names = rank_players(scores)

    if names:
        return names[0]

    return None
