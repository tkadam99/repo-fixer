from .orders import Item, Order
from .pricing import order_total


def _format_cents(amount: int) -> str:
    dollars, cents = divmod(abs(amount), 100)
    sign = "-" if amount < 0 else ""
    return f"{sign}${dollars}.{cents:02d}"


def _render_item(item: Item) -> str:
    name = item["name"]
    quantity = item["qty"]
    line_total = item["price"] * quantity

    return f"{name} x {quantity} - {_format_cents(line_total)}"


def render_receipt(order: Order) -> str:
    lines = [
        _render_item(item)
        for item in order["items"]
    ]
    total = _format_cents(order_total(order))
    lines.append(f"Total - {total}")
    return "\n".join(lines)
