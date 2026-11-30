import pytest

from src.pagination import has_next_page, page_count, page_label, paginate


def test_page_count_for_exact_multiple():
    assert page_count(6, 2) == 3
    assert has_next_page(6, 2, 2)
    assert not has_next_page(6, 3, 2)


@pytest.mark.parametrize(("page", "expected"), [(1, [1, 2]), (2, [3, 4])])
def test_paginate_first_and_middle_pages(page, expected):
    assert paginate([1, 2, 3, 4, 5, 6], page, 2) == expected


def test_empty_list():
    assert page_count(0, 2) == 0
    assert paginate([], 1, 2) == []
    assert not has_next_page(0, 1, 2)
    assert page_label(0, 1, 2) == "Showing 0-0 of 0"


@pytest.mark.parametrize("page", [0, 4])
def test_page_outside_range(page):
    assert paginate([1, 2, 3, 4, 5], page, 2) == []
    assert not has_next_page(5, page, 2)
    assert page_label(5, page, 2) == "Showing 0-0 of 5"


@pytest.mark.parametrize(
    ("helper", "args"),
    [
        (page_count, (5,)),
        (paginate, ([1, 2, 3, 4, 5], 1)),
        (has_next_page, (5, 1)),
        (page_label, (5, 1)),
    ],
)
def test_invalid_page_size(helper, args):
    with pytest.raises(ValueError):
        helper(*args, per_page=0)


def test_partial_last_page():
    assert paginate([1, 2, 3, 4, 5], 3, 2) == [5]
    assert page_count(5, 2) == 3
    assert has_next_page(5, 2, 2)
    assert not has_next_page(5, 3, 2)
    assert page_label(5, 3, 2) == "Showing 5-5 of 5"
