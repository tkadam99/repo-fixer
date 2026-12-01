from dataclasses import dataclass, field

from .shipping import shipping_cost


CartItem = tuple[str, int, int]


@dataclass
class Cart:
    items: list[CartItem] = field(default_factory=list)

    def subtotal(self) -> int:
        return sum(
            price_cents * qty
            for _, price_cents, qty in self.items
        )

    def checkout_total(self, is_member: bool, weight_grams: int) -> int:
        subtotal = self.subtotal()
        shipping = shipping_cost(subtotal, is_member, weight_grams)
        return subtotal + shipping
