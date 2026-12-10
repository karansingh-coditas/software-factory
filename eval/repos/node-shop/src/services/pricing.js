import { round2, sum } from "../domain/money.js";
import { lineTotal, orderWeight } from "../domain/order.js";
import { couponDiscount, vipDiscount } from "./discounts.js";
import { shippingCost } from "./shipping.js";
import { taxFor } from "./tax.js";

/**
 * Price a set of order lines for a customer.
 * Returns { subtotal, discount, shipping, tax, total }.
 */
export function priceOrder({ lines, customer, coupon, today }) {
  const subtotal = sum(lines.map(lineTotal));
  const discount = round2(vipDiscount(customer, subtotal) + (coupon ? couponDiscount(coupon, subtotal, today) : 0));
  const net = round2(subtotal - discount);
  const shipping = shippingCost(orderWeight(lines), customer.region);
  const tax = taxFor(customer.region, net);
  return { subtotal, discount, shipping, tax, total: round2(net + shipping + tax) };
}
