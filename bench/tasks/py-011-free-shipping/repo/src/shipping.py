FREE_SHIPPING_MINIMUM = 5000


def meets_minimum(subtotal_cents: int) -> bool:
    return subtotal_cents >= FREE_SHIPPING_MINIMUM


def has_membership(is_member: bool) -> bool:
    return is_member


def qualifies_for_free_shipping(subtotal_cents: int, is_member: bool) -> bool:
    return meets_minimum(subtotal_cents) and has_membership(is_member)


def shipping_cost(
    subtotal_cents: int,
    is_member: bool,
    weight_grams: int,
) -> int:
    if qualifies_for_free_shipping(subtotal_cents, is_member):
        return 0

    extra_weight = max(0, weight_grams - 1000)
    extra_blocks = extra_weight // 500
    return 500 + 100 * extra_blocks
