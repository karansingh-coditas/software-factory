export const ORDER_STATUS = { PLACED: "placed", SHIPPED: "shipped", CANCELLED: "cancelled" };

export function createOrder({ id, customerId, lines, placedAt, pricing, dispatchDate }) {
  if (!lines.length) throw new Error("An order needs at least one line");
  return { id, customerId, lines, placedAt, pricing, dispatchDate, status: ORDER_STATUS.PLACED };
}

export function lineTotal(line) {
  return line.unitPrice * line.qty;
}

export function orderWeight(lines) {
  return lines.reduce((w, l) => w + l.weightKg * l.qty, 0);
}
