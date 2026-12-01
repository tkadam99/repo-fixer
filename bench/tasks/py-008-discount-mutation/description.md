# py-008-discount-mutation

## The mini-project

The code manages shopping cart items, calculates discounts and totals in cents, and renders a receipt. A discount preview returns a new order so the original can still be used for the final charge.

- `src/__init__.py` marks `src` as a Python package.
- `src/pricing.py` validates and applies discounts, rounds prices down to cents, and calculates order totals.
- `src/orders.py` defines cart data and provides item addition, removal, and quantity counts.
- `src/receipt.py` formats each price times its quantity and shows the order total.

## The seeded bug

The planned injection replaces two lines inside `apply_discount` in `src/pricing.py`.

```diff
-    for item in order["items"]:
-        item["price"] = reduce_price(item["price"], percent)
-    return {**order, "items": order["items"]}
+    new_items = [{**item, "price": reduce_price(item["price"], percent)} for item in order["items"]]
+    return {**order, "items": new_items}
```

Returning a new outer dictionary can make it look like the original order is safe even though both dictionaries hold the same items.

## The symptom

`test_discount_does_not_change_the_original_order` saves a deep copy before applying a 10 percent discount. It expects the original to still equal that copy. The planned bug would change the original prices from 300 and 800 cents to 270 and 720 cents.

`issue.md` says the discount appeared on the final charge after the user only previewed it.

## Why only one test fails

- `test_discount_rounds_down_and_updates_total` and both cases of `test_discount_accepts_percentage_limits` inspect only the returned order. Its prices are the same in both versions.
- Both cases of `test_discount_rejects_out_of_range_percentages` raise before either version touches the items.
- `test_add_item_appends_to_a_new_order`, `test_remove_item_keeps_the_other_items`, `test_removing_an_absent_item_keeps_the_contents`, and `test_item_count_sums_quantities` use the order helpers without applying discounts.
- `test_receipt_lists_each_line_total_and_the_order_total` and `test_empty_receipt_shows_zero_total` render orders directly.

Every test builds its own order. Only the target inspects the original after applying a discount.

## Difficulty

Medium. The target calls `apply_discount` directly. The cause is in that function, but finding it requires following the references from the outer order to the item list and its dictionaries.

## Narrow fixes that would also pass

Inside `apply_discount`, copy each item dictionary before running the discount loop. That would pass all tests. Copying just the list would still leave the item dictionaries shared, so the target would fail. Copying the order only in `render_receipt` would also leave the target failing because it calls pricing directly. Editing a test to pass a copy would be undone when the harness restores the tests.

## Validation record

12 tests total. The correct version passed all 12 in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
