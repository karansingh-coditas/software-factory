import { VIP_DISCOUNT_RATE } from "../config.js";
import { isVip } from "../domain/customer.js";
import { round2 } from "../domain/money.js";

export const COUPONS = {
  WELCOME10: { type: "percent", value: 0.1, expires: "2099-12-31" },
  SPRING5: { type: "fixed", value: 5, expires: "2024-05-31" },
};

export function couponDiscount(code, subtotal, today) {
  const coupon = COUPONS[code];
  if (!coupon) throw new Error("Unknown coupon");
  const amount = coupon.type === "percent" ? subtotal * coupon.value : coupon.value;
  return round2(Math.min(amount, subtotal));
}

export function vipDiscount(customer, subtotal) {
  return isVip(customer) ? round2(subtotal * VIP_DISCOUNT_RATE) : 0;
}
