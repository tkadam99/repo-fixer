import pytest

from src.store import Store


def test_unknown_sku_has_zero_stock():
    store = Store()

    assert store.stock_level("AB-1") == 0


def test_add_stock_accumulates_per_sku():
    store = Store()
    store.add_stock("AB-1", 3)
    store.add_stock("CD-2", 4)
    store.add_stock("AB-1", 2)

    assert store.stock_level("AB-1") == 5
    assert store.stock_level("CD-2") == 4


@pytest.mark.parametrize("qty", [0, -1])
def test_add_stock_requires_positive_quantity(qty):
    store = Store()
    with pytest.raises(ValueError, match="^quantity must be positive$"):
        store.add_stock("AB-1", qty)

    assert store.stock_level("AB-1") == 0


def test_remove_stock_decreases_the_level():
    store = Store()
    store.add_stock("AB-1", 5)
    store.remove_stock("AB-1", 2)

    assert store.stock_level("AB-1") == 3


def test_remove_stock_can_take_the_entire_level():
    store = Store()
    store.add_stock("AB-1", 5)
    store.remove_stock("AB-1", 5)

    assert store.stock_level("AB-1") == 0


def test_remove_stock_rejects_a_shortage():
    store = Store()
    store.add_stock("AB-1", 5)
    with pytest.raises(ValueError, match="^not enough stock$"):
        store.remove_stock("AB-1", 6)

    assert store.stock_level("AB-1") == 5


def test_remove_stock_requires_positive_quantity():
    store = Store()
    store.add_stock("AB-1", 5)
    with pytest.raises(ValueError, match="^quantity must be positive$"):
        store.remove_stock("AB-1", 0)

    assert store.stock_level("AB-1") == 5


def test_stock_added_with_spaces_is_found_by_clean_sku():
    store = Store()
    store.add_stock(" ab-1 ", 5)

    assert store.stock_level("AB-1") == 5
