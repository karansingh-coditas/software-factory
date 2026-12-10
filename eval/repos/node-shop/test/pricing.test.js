import { test } from "node:test";
import assert from "node:assert/strict";
import { priceOrder } from "../src/services/pricing.js";

const us = { id: "c1", region: "US", tier: "standard" };
const lines = [{ sku: "mug", qty: 2, unitPrice: 12.5, weightKg: 0.4 }];

test("prices a standard order", () => {
  assert.deepEqual(priceOrder({ lines, customer: us, today: "2026-03-04" }), {
    subtotal: 25, discount: 0, shipping: 6.19, tax: 1.75, total: 32.94,
  });
});

test("applies a percentage coupon", () => {
  const p = priceOrder({ lines, customer: us, coupon: "WELCOME10", today: "2026-03-04" });
  assert.equal(p.discount, 2.5);
});

test("rejects unknown coupons", () => {
  assert.throws(() => priceOrder({ lines, customer: us, coupon: "NOPE", today: "2026-03-04" }), /Unknown coupon/);
});
