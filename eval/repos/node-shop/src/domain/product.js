export function createProduct({ sku, name, price, weightKg = 0 }) {
  if (!sku) throw new Error("Product sku is required");
  if (!(price >= 0)) throw new Error("Product price must be a non-negative number");
  return { sku, name: name ?? sku, price, weightKg };
}
