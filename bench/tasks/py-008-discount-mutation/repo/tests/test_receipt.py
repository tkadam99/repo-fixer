from src.receipt import render_receipt


def test_receipt_lists_each_line_total_and_the_order_total():
    order = {
        "items": [
            {"name": "tea", "price": 255, "qty": 2},
            {"name": "mug", "price": 805, "qty": 1},
        ],
        "coupon": None,
    }

    assert render_receipt(order) == (
        "tea x 2 - $5.10\n"
        "mug x 1 - $8.05\n"
        "Total - $13.15"
    )


def test_empty_receipt_shows_zero_total():
    order = {"items": [], "coupon": None}

    assert render_receipt(order) == "Total - $0.00"
