export function createOrderRepo(store) {
  return {
    add: (order) => store.set(order.id, order),
    get: (id) => store.get(id),
    all: () => store.values(),
  };
}
