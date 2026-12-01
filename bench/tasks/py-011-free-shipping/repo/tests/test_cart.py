from src.cart import Cart
from src.format import render_total


def test_subtotal_multiplies_prices_and_quantities():
    cart = Cart([("tea", 1250, 2), ("mug", 800, 1)])

    assert cart.subtotal() == 3300


def test_checkout_total_with_free_shipping():
    cart = Cart([("tea", 2500, 2), ("mug", 800, 1)])

    assert cart.checkout_total(is_member=True, weight_grams=2200) == 5800


def test_checkout_total_includes_paid_shipping():
    cart = Cart([("tea", 1200, 2)])

    assert cart.checkout_total(is_member=False, weight_grams=2050) == 3100


def test_render_total_shows_shipping_and_totals():
    cart = Cart([("tea", 125, 2), ("mug", 1799, 1)])

    assert render_total(cart, is_member=False, weight_grams=1500) == (
        "Subtotal: $20.49\n"
        "Shipping: $6.00\n"
        "Total: $26.49"
    )
