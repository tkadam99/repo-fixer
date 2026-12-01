import pytest

from src.shipping import qualifies_for_free_shipping, shipping_cost


def test_member_at_the_minimum_qualifies():
    assert qualifies_for_free_shipping(5000, True) is True


def test_non_member_below_the_minimum_does_not_qualify():
    assert qualifies_for_free_shipping(4999, False) is False


def test_qualified_order_has_no_shipping_charge():
    assert shipping_cost(6000, True, 3000) == 0


@pytest.mark.parametrize(
    ("weight_grams", "expected"),
    [(1000, 500), (1499, 500), (1500, 600), (2350, 700)],
)
def test_paid_shipping_charges_for_full_weight_blocks(weight_grams, expected):
    assert shipping_cost(2400, False, weight_grams) == expected


def test_member_gets_free_shipping_on_a_small_order():
    assert shipping_cost(1200, True, 1200) == 0
