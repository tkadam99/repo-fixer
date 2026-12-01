from .cart import Cart
from .shipping import shipping_cost


def format_money(cents: int) -> str:
    dollars, remainder = divmod(abs(cents), 100)
    sign = "-" if cents < 0 else ""
    return f"{sign}${dollars}.{remainder:02d}"


def render_total(
    cart: Cart,
    is_member: bool,
    weight_grams: int,
) -> str:
    subtotal = cart.subtotal()
    shipping = shipping_cost(subtotal, is_member, weight_grams)
    total = subtotal + shipping

    lines = [
        f"Subtotal: {format_money(subtotal)}",
        f"Shipping: {format_money(shipping)}",
        f"Total: {format_money(total)}",
    ]
    return "\n".join(lines)
