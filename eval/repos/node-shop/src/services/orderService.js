import { createOrder } from "../domain/order.js";
import { addDays, toIsoDate } from "../util/dates.js";
import { nextId } from "../util/ids.js";
import { priceOrder } from "./pricing.js";

export function createOrderService({ products, customers, orders, inventory, notifier, clock = () => new Date() }) {
  return {
    placeOrder({ customerId, items, coupon }) {
      const customer = customers.get(customerId);
      if (!customer) throw new Error("Unknown customer");
      const lines = items.map(({ sku, qty }) => {
        const product = products.get(sku);
        if (!product) throw new Error(`Unknown product ${sku}`);
        return { sku, qty, unitPrice: product.price, weightKg: product.weightKg };
      });
      const now = clock();
      const pricing = priceOrder({ lines, customer, coupon, today: toIsoDate(now) });
      inventory.reserve(lines);
      const order = createOrder({
        id: nextId("ord"),
        customerId,
        lines,
        placedAt: now.toISOString(),
        pricing,
        dispatchDate: toIsoDate(addDays(now, 1)),
      });
      orders.add(order);
      notifier.notify("order_placed", { orderId: order.id, total: pricing.total });
      return order;
    },
  };
}
