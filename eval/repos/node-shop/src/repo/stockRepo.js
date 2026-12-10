export function createStockRepo(store) {
  return {
    set: (sku, qty) => store.set(sku, qty),
    get: (sku) => store.get(sku) ?? 0,
    decrement(sku, qty) {
      store.set(sku, (store.get(sku) ?? 0) - qty);
    },
    increment(sku, qty) {
      store.set(sku, (store.get(sku) ?? 0) + qty);
    },
  };
}
