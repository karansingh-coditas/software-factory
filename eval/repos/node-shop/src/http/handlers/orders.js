import { requireFields } from "../validate.js";

export function createOrderHandlers({ orderService, orders }) {
  return {
    create({ body }) {
      requireFields(body, ["customerId", "items"]);
      const order = orderService.placeOrder(body);
      return { status: 201, body: order };
    },
    get({ params }) {
      const order = orders.get(params.id);
      return order ? { status: 200, body: order } : { status: 404, body: { error: "Order not found" } };
    },
  };
}
