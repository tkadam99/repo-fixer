from .keys import normalize_sku


class Store:
    def __init__(self) -> None:
        self.levels: dict[str, int] = {}

    def add_stock(self, sku: str, qty: int) -> None:
        key = sku
        if qty <= 0:
            raise ValueError("quantity must be positive")

        self.levels[key] = self.levels.get(key, 0) + qty

    def remove_stock(self, sku: str, qty: int) -> None:
        key = normalize_sku(sku)
        if qty <= 0:
            raise ValueError("quantity must be positive")

        current = self.levels.get(key, 0)
        if current < qty:
            raise ValueError("not enough stock")

        self.levels[key] = current - qty

    def stock_level(self, sku: str) -> int:
        key = normalize_sku(sku)
        return self.levels.get(key, 0)
