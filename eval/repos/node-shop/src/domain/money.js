import { CURRENCY } from "../config.js";

/** Round to cents. */
export function round2(amount) {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export function sum(amounts) {
  return round2(amounts.reduce((a, b) => a + b, 0));
}

export function formatMoney(amount, currency = CURRENCY) {
  return `${round2(amount).toFixed(2)} ${currency}`;
}
