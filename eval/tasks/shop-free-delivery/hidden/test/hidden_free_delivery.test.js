import { test } from "node:test";
import assert from "node:assert/strict";
import { priceOrder } from "../src/services/pricing.js";

const us = { id: "c1", region: "US", tier: "standard" };
const today = "2026-03-04";

test("hidden: orders of 50.00 or more after discounts ship free", () => {
  const p = priceOrder({ lines: [{ sku: "lamp", qty: 2, unitPrice: 40, weightKg: 2 }], customer: us, today });
  assert.equal(p.shipping, 0);
  assert.equal(p.total, 85.6);
  const exactly = priceOrder({ lines: [{ sku: "x", qty: 1, unitPrice: 50, weightKg: 1 }], customer: us, today });
  assert.equal(exactly.shipping, 0);
});

test("hidden: smaller orders still pay delivery, judged after discounts", () => {
  const small = priceOrder({ lines: [{ sku: "x", qty: 1, unitPrice: 49.99, weightKg: 1 }], customer: us, today });
  assert.equal(small.shipping, 6.49);
  const discounted = priceOrder({ lines: [{ sku: "x", qty: 1, unitPrice: 55, weightKg: 1 }], customer: us, coupon: "WELCOME10", today });
  assert.equal(discounted.shipping, 6.49);
});
