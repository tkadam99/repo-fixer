from .keys import normalize_sku
from .store import Store


def low_stock(store: Store, threshold: int) -> list[str]:
    return sorted(
        sku
        for sku, level in store.levels.items()
        if level < threshold
    )


def total_units(store: Store) -> int:
    return sum(store.levels.values())


def describe(store: Store, sku: str) -> str:
    key = normalize_sku(sku)
    return f"{key}: {store.stock_level(key)}"
