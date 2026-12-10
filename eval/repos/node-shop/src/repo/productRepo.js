import { createProduct } from "../domain/product.js";

export function createProductRepo(store) {
  return {
    add(fields) {
      const product = createProduct(fields);
      store.set(product.sku, product);
      return product;
    },
    get: (sku) => store.get(sku),
    all: () => store.values(),
  };
}
