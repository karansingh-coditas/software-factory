import { createCustomer } from "../domain/customer.js";

export function createCustomerRepo(store) {
  return {
    add(fields) {
      const customer = createCustomer(fields);
      store.set(customer.id, customer);
      return customer;
    },
    get: (id) => store.get(id),
  };
}
