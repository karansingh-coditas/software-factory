export class Cart {
  constructor() {
    this.items = new Map();
  }

  addItem(sku, qty = 1) {
    if (qty <= 0) throw new Error("Quantity must be positive");
    this.items.set(sku, (this.items.get(sku) ?? 0) + qty);
  }

  removeItem(sku) {
    this.items.delete(sku);
  }

  toItems() {
    return [...this.items.entries()].map(([sku, qty]) => ({ sku, qty }));
  }
}
