from copy import deepcopy

import pytest

from src.pricing import apply_discount, order_total


def test_discount_rounds_down_and_updates_total():
    order = {
        "items": [
            {"name": "tea", "price": 199, "qty": 3},
            {"name": "mug", "price": 800, "qty": 1},
        ],
        "coupon": "SAVE",
    }

    discounted = apply_discount(order, 10.5)

    assert discounted == {
        "items": [
            {"name": "tea", "price": 178, "qty": 3},
            {"name": "mug", "price": 716, "qty": 1},
        ],
        "coupon": "SAVE",
    }
    assert all(isinstance(item["price"], int) for item in discounted["items"])
    assert order_total(discounted) == 1250


@pytest.mark.parametrize(("percent", "price"), [(0, 250), (100, 0)])
def test_discount_accepts_percentage_limits(percent, price):
    order = {"items": [{"name": "tea", "price": 250, "qty": 1}], "coupon": None}

    discounted = apply_discount(order, percent)

    assert discounted["items"][0]["price"] == price


@pytest.mark.parametrize("percent", [-1, 101])
def test_discount_rejects_out_of_range_percentages(percent):
    order = {"items": [{"name": "tea", "price": 250, "qty": 1}], "coupon": None}

    with pytest.raises(ValueError, match="^percent must be between 0 and 100$"):
        apply_discount(order, percent)


def test_discount_does_not_change_the_original_order():
    order = {
        "items": [
            {"name": "tea", "price": 300, "qty": 1},
            {"name": "mug", "price": 800, "qty": 2},
        ],
        "coupon": None,
    }
    original = deepcopy(order)

    apply_discount(order, 10)

    assert order == original
