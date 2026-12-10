import pytest

from inventory import Inventory


def test_hidden_total_value():
    inv = Inventory()
    assert inv.total_value() == 0.0
    inv.add("apple", 3, 0.5)
    inv.add("pear", 2, 1.25)
    assert inv.total_value() == pytest.approx(4.0)
    assert isinstance(inv.total_value(), float)
