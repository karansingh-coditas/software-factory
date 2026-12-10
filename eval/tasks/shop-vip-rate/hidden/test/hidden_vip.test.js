import { test } from "node:test";
import assert from "node:assert/strict";
import { priceOrder } from "../src/services/pricing.js";

const vip = { id: "c2", region: "EU", tier: "vip" };
const std = { id: "c1", region: "US", tier: "standard" };
const lines = [{ sku: "x", qty: 1, unitPrice: 100, weightKg: 1 }];

test("hidden: VIPs get 10% off", () => {
  assert.equal(priceOrder({ lines, customer: vip, today: "2026-03-04" }).discount, 10);
  assert.equal(priceOrder({ lines, customer: vip, coupon: "WELCOME10", today: "2026-03-04" }).discount, 20);
  assert.equal(priceOrder({ lines, customer: std, today: "2026-03-04" }).discount, 0);
});
