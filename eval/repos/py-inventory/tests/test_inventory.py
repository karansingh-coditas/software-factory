import pytest

from inventory import Inventory


def test_add_accumulates_quantity():
    inv = Inventory()
    inv.add("apple", 3, 0.5)
    inv.add("apple", 2, 0.5)
    assert inv.quantity("apple") == 5


def test_add_rejects_non_positive_quantity():
    inv = Inventory()
    with pytest.raises(ValueError):
        inv.add("apple", 0, 0.5)


def test_remove_reduces_quantity():
    inv = Inventory()
    inv.add("pear", 4, 1.0)
    inv.remove("pear", 1)
    assert inv.quantity("pear") == 3
