from src.report import describe, low_stock, total_units
from src.store import Store


def test_low_stock_lists_only_levels_below_the_threshold_in_order():
    store = Store()
    store.add_stock("ZX-3", 1)
    store.add_stock("AB-1", 2)
    store.add_stock("CD-2", 3)
    store.add_stock("EF-4", 5)

    assert low_stock(store, 3) == ["AB-1", "ZX-3"]


def test_total_units_sums_current_levels():
    store = Store()
    store.add_stock("AB-1", 5)
    store.add_stock("CD-2", 4)
    store.remove_stock("AB-1", 2)

    assert total_units(store) == 7


def test_describe_shows_stock_level():
    store = Store()
    store.add_stock("AB-1", 5)

    assert describe(store, "AB-1") == "AB-1: 5"
    assert describe(store, "CD-2") == "CD-2: 0"
