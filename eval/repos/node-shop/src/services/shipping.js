import { SHIPPING_RATES } from "../config.js";
import { round2 } from "../domain/money.js";

export function shippingCost(weightKg, region) {
  const rate = SHIPPING_RATES[region];
  if (!rate) throw new Error(`No shipping rate for ${region}`);
  return round2(rate.base + rate.perKg * weightKg);
}
