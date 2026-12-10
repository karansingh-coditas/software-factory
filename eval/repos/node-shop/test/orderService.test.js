import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("placing an order prices it, reserves stock and notifies", () => {
  const app = seededApp();
  const order = app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "mug", qty: 2 }] });
  assert.equal(order.status, "placed");
  assert.equal(order.pricing.total, 32.94);
  assert.equal(order.dispatchDate, "2026-03-05");
  assert.equal(app.repos.stock.get("mug"), 18);
  assert.deepEqual(app.services.notifier.sent.map((m) => m.event), ["order_placed"]);
});

test("orders fail when stock is insufficient", () => {
  const app = seededApp();
  assert.throws(() => app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "lamp", qty: 9 }] }), /Insufficient stock/);
});
