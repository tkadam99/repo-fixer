# py-012-stale-stock

## The mini-project

The code records inventory by item code, updates quantities, and reports current levels. It can also add a batch of deliveries and return the total units received.

- `src/__init__.py` marks `src` as a Python package.
- `src/keys.py` strips and uppercases item codes and rejects blank ones.
- `src/store.py` records additions, removals, and lookups.
- `src/report.py` lists low stock, sums inventory, and describes a single item.
- `src/restock.py` adds deliveries using the store.

## The seeded bug

The planned injection changes one line in `Store.add_stock` in `src/store.py`.

```diff
-        key = sku
+        key = normalize_sku(sku)
```

Using the original input for one write can go unnoticed when item codes arrive in their expected form.

## The symptom

`test_stock_added_with_spaces_is_found_by_clean_sku` adds five units under `" ab-1 "` and looks up `"AB-1"`. The planned bug would store the units under the raw code. The lookup would return zero instead of five.

`issue.md` says that stock disappeared from view when the item was looked up using the clean code.

## Why only one test fails

- `test_unknown_sku_has_zero_stock` looks up a normalized code in an empty store.
- `test_add_stock_accumulates_per_sku` and both cases of `test_add_stock_requires_positive_quantity` use normalized codes. Invalid quantities still raise before the write.
- `test_remove_stock_decreases_the_level`, `test_remove_stock_can_take_the_entire_level`, `test_remove_stock_rejects_a_shortage`, and `test_remove_stock_requires_positive_quantity` use normalized codes for every write and lookup.
- `test_low_stock_lists_only_levels_below_the_threshold_in_order`, `test_total_units_sums_current_levels`, and `test_describe_shows_stock_level` use normalized codes throughout.
- `test_restock_adds_every_delivery_and_returns_units_added` uses normalized delivery codes and lookups. `test_restock_with_no_deliveries_adds_zero_units` uses a normalized code for its initial stock and lookup.
- `test_normalize_sku_strips_spaces`, `test_normalize_sku_uppercases_letters`, and `test_normalize_sku_rejects_blank_input` call the normalizer directly. They never use the store.

Only the target passes an unnormalized code to a Store method.

## Difficulty

Hard. The target writes through `add_stock` and reads through `stock_level`. Compare both with `remove_stock` to see how the three methods choose their keys. The normalizer in `keys.py` is correct. The planned change affects only the write in `store.py`.

## Narrow fixes that would also pass

A fallback in `stock_level` could scan the stored keys and return the first one that normalizes to the requested code. That would pass the target while leaving raw keys in the store. Removals and reports could still disagree with the lookup. Normalizing only the lookup input would leave the target failing because the stored key would still be raw. The real fix is to normalize the code in `add_stock` before writing it.

## Validation record

17 tests total. All 14 store, report, and restock tests and all three direct normalizer tests passed in the sandbox. The planned bug has yet to be injected or tested, and there is no reference patch yet.
