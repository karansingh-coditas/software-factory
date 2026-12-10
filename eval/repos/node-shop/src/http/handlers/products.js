import { requireFields } from "../validate.js";

export function createProductHandlers({ products, stock }) {
  return {
    list() {
      return { status: 200, body: products.all().map((p) => ({ ...p, inStock: stock.get(p.sku) })) };
    },
    create({ body }) {
      requireFields(body, ["sku", "price"]);
      const product = products.add(body);
      stock.set(product.sku, body.stock ?? 0);
      return { status: 201, body: product };
    },
  };
}
