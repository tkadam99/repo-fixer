# py-011-free-shipping

## The mini-project

The code calculates free or paid shipping from the subtotal, membership, and shipment weight. It also totals cart items and formats a checkout summary.

- `src/__init__.py` marks `src` as a Python package.
- `src/shipping.py` checks free-shipping eligibility and calculates the weight charge.
- `src/cart.py` calculates the subtotal and adds shipping at checkout.
- `src/format.py` formats amounts in dollars and displays the shipping charge and total.

## The seeded bug

The planned injection changes one line in `qualifies_for_free_shipping` in `src/shipping.py`.

```diff
-    return meets_minimum(subtotal_cents) and has_membership(is_member)
+    return meets_minimum(subtotal_cents) or has_membership(is_member)
```

Both operators agree when the order meets both criteria or neither. Testing both criteria together can hide the mistake.

## The symptom

`test_member_gets_free_shipping_on_a_small_order` calls `shipping_cost(1200, True, 1200)` and expects zero. With the planned bug, the order would fail the eligibility check and shipping would cost 500 cents.

`issue.md` says a member was charged shipping on a small order.

## Why only one test fails

| Test | Subtotal in cents | Member | Eligibility inputs |
| --- | ---: | --- | --- |
| `test_member_at_the_minimum_qualifies` | 5000 | Yes | Both true |
| `test_non_member_below_the_minimum_does_not_qualify` | 4999 | No | Both false |
| `test_qualified_order_has_no_shipping_charge` | 6000 | Yes | Both true |
| `test_paid_shipping_charges_for_full_weight_blocks`, 1000 g | 2400 | No | Both false |
| `test_paid_shipping_charges_for_full_weight_blocks`, 1499 g | 2400 | No | Both false |
| `test_paid_shipping_charges_for_full_weight_blocks`, 1500 g | 2400 | No | Both false |
| `test_paid_shipping_charges_for_full_weight_blocks`, 2350 g | 2400 | No | Both false |
| `test_checkout_total_with_free_shipping` | 5800 | Yes | Both true |
| `test_checkout_total_includes_paid_shipping` | 2400 | No | Both false |
| `test_render_total_shows_shipping_and_totals` | 2049 | No | Both false |
| `test_member_gets_free_shipping_on_a_small_order` | 1200 | Yes | Minimum false, member true |

`test_subtotal_multiplies_prices_and_quantities` stops at the item subtotal and does not check shipping.

## Difficulty

Medium. The target calls `shipping_cost`, which calls `qualifies_for_free_shipping`. The eligibility function combines two named helpers in the same file.

## Narrow fixes that would also pass

Making a membership exception only in `shipping_cost` would pass the suite. The target goes through that function, and the direct eligibility tests use cases where both criteria agree. The eligibility function would still give the wrong result when exactly one criterion is true.

## Validation record

12 tests total. The correct version passed all 12 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
