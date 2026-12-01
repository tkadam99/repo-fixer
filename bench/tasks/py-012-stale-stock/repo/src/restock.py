from .store import Store


def restock_all(store: Store, orders: list[tuple[str, int]]) -> int:
    units_added = 0
    for sku, qty in orders:
        store.add_stock(sku, qty)
        units_added += qty
    return units_added
