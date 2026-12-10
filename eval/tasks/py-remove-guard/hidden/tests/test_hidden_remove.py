import pytest

from inventory import Inventory


def test_hidden_remove_more_than_stock_raises_and_keeps_stock():
    inv = Inventory()
    inv.add("apple", 2, 0.5)
    with pytest.raises(ValueError):
        inv.remove("apple", 3)
    assert inv.quantity("apple") == 2


def test_hidden_remove_unknown_sku_raises():
    with pytest.raises(ValueError):
        Inventory().remove("ghost", 1)


def test_hidden_remove_exact_stock_is_fine():
    inv = Inventory()
    inv.add("pear", 2, 1.0)
    inv.remove("pear", 2)
    assert inv.quantity("pear") == 0
