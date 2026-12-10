import { TAX_RATES } from "../config.js";
import { round2 } from "../domain/money.js";

export function taxFor(region, amount) {
  const rate = TAX_RATES[region];
  if (rate === undefined) throw new Error(`No tax rate for ${region}`);
  return round2(amount * rate);
}
