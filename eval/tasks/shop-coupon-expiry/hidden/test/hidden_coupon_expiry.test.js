import { test } from "node:test";
import assert from "node:assert/strict";
import { priceOrder } from "../src/services/pricing.js";

const us = { id: "c1", region: "US", tier: "standard" };
const lines = [{ sku: "x", qty: 1, unitPrice: 30, weightKg: 1 }];

test("hidden: expired coupons are rejected", () => {
  assert.throws(() => priceOrder({ lines, customer: us, coupon: "SPRING5", today: "2026-03-04" }), /Coupon expired/);
  assert.throws(() => priceOrder({ lines, customer: us, coupon: "SPRING5", today: "2024-06-01" }), /Coupon expired/);
});

test("hidden: coupons are valid up to and including their expiry date", () => {
  assert.equal(priceOrder({ lines, customer: us, coupon: "SPRING5", today: "2024-05-31" }).discount, 5);
  assert.equal(priceOrder({ lines, customer: us, coupon: "WELCOME10", today: "2026-03-04" }).discount, 3);
});
