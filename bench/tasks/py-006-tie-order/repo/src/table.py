from collections import defaultdict

from .scores import Score, rank_players


def format_row(
    rank: int,
    name: str,
    points: int,
) -> str:
    return f"{rank}. {name} - {points}"


def _points_by_name(scores: list[Score]) -> dict[str, list[int]]:
    groups: dict[str, list[int]] = defaultdict(list)

    for name, points in scores:
        groups[name].append(points)

    for points_for_name in groups.values():
        points_for_name.sort()

    return groups


def render_table(scores: list[Score]) -> str:
    names = rank_players(scores)
    if not names:
        return ""

    points_by_name = _points_by_name(scores)
    rows: list[str] = []

    for rank, name in enumerate(names, start=1):
        points = points_by_name[name].pop()
        row = format_row(
            rank=rank,
            name=name,
            points=points,
        )
        rows.append(row)

    return "\n".join(rows)
