def normalize_sku(sku: str) -> str:
    key = sku.strip().upper()
    if not key:
        raise ValueError("sku must not be empty")
    return key
