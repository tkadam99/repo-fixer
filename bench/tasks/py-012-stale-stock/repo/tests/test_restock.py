from src.restock import restock_all
from src.store import Store


def test_restock_adds_every_delivery_and_returns_units_added():
    store = Store()
    store.add_stock("AB-1", 2)
    orders = [("CD-2", 4), ("AB-1", 3), ("CD-2", 1)]

    assert restock_all(store, orders) == 8
    assert store.stock_level("AB-1") == 5
    assert store.stock_level("CD-2") == 5


def test_restock_with_no_deliveries_adds_zero_units():
    store = Store()
    store.add_stock("AB-1", 4)

    assert restock_all(store, []) == 0
    assert store.stock_level("AB-1") == 4
