import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("hidden: low stock triggers a notification after order_placed", () => {
  const app = seededApp();
  app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "lamp", qty: 4 }, { sku: "mug", qty: 2 }] });
  const sent = app.services.notifier.sent;
  assert.deepEqual(sent.map((m) => m.event), ["order_placed", "low_stock"]);
  assert.deepEqual(sent[1].payload, { sku: "lamp", remaining: 4 });
});

test("hidden: no low stock notification when plenty remains", () => {
  const app = seededApp();
  app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "mug", qty: 2 }] });
  assert.deepEqual(app.services.notifier.sent.map((m) => m.event), ["order_placed"]);
});
