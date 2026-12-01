import pytest

from src.keys import normalize_sku


def test_normalize_sku_strips_spaces():
    assert normalize_sku(" AB-1 ") == "AB-1"


def test_normalize_sku_uppercases_letters():
    assert normalize_sku("ab-1") == "AB-1"


def test_normalize_sku_rejects_blank_input():
    for sku in ("", "   "):
        with pytest.raises(ValueError, match="^sku must not be empty$"):
            normalize_sku(sku)
