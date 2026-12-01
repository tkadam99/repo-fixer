from fractions import Fraction

from .orders import Order


def reduce_price(price: int, percent: int | float) -> int:
    remaining = 100 - Fraction(str(percent))
    return price * remaining // 100


def apply_discount(order: Order, percent: int | float) -> Order:
    if not 0 <= percent <= 100:
        raise ValueError("percent must be between 0 and 100")

    for item in order["items"]:
        item["price"] = reduce_price(item["price"], percent)
    return {**order, "items": order["items"]}


def order_total(order: Order) -> int:
    return sum(
        item["price"] * item["qty"]
        for item in order["items"]
    )
