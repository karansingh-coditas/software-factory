export function createInventoryService({ stock }) {
  return {
    available(sku) {
      return stock.get(sku);
    },
    reserve(lines) {
      for (const line of lines) {
        if (stock.get(line.sku) < line.qty) throw new Error(`Insufficient stock for ${line.sku}`);
      }
      for (const line of lines) stock.decrement(line.sku, line.qty);
    },
    release(lines) {
      for (const line of lines) stock.increment(line.sku, line.qty);
    },
  };
}
