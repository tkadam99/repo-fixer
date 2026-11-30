from collections.abc import Sequence
from typing import TypeVar


T = TypeVar("T")


def page_count(total_items: int, per_page: int) -> int:
    if per_page <= 0:
        raise ValueError("per_page must be positive")
    if total_items < 0:
        raise ValueError("total_items must be non-negative")
    return total_items // per_page


def paginate(items: Sequence[T], page: int, per_page: int) -> list[T]:
    pages = page_count(len(items), per_page)
    if not 1 <= page <= pages:
        return []
    start = (page - 1) * per_page
    return list(items[start : start + per_page])


def has_next_page(total_items: int, page: int, per_page: int) -> bool:
    pages = page_count(total_items, per_page)
    return 1 <= page < pages


def page_label(total_items: int, page: int, per_page: int) -> str:
    pages = page_count(total_items, per_page)
    if not 1 <= page <= pages:
        return f"Showing 0-0 of {total_items}"
    start = (page - 1) * per_page + 1
    end = min(page * per_page, total_items)
    return f"Showing {start}-{end} of {total_items}"
