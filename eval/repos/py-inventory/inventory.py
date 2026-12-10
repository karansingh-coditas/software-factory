"""A tiny in-memory inventory."""


class Inventory:
    """Tracks stock levels and unit prices of products, keyed by SKU."""

    def __init__(self):
        self._stock = {}
        self._prices = {}

    def add(self, sku, quantity, price):
        """Add `quantity` units of `sku` at unit `price`."""
        if quantity <= 0:
            raise ValueError("quantity must be positive")
        self._stock[sku] = self._stock.get(sku, 0) + quantity
        self._prices[sku] = price

    def remove(self, sku, quantity):
        """Remove `quantity` units of `sku`."""
        self._stock[sku] = self._stock.get(sku, 0) - quantity

    def quantity(self, sku):
        """Units of `sku` currently in stock."""
        return self._stock.get(sku, 0)
