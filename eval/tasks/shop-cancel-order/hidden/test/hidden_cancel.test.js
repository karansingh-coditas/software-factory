import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("hidden: cancelling an order restores stock and notifies", () => {
  const app = seededApp();
  const created = app.router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "mug", qty: 3 }] });
  assert.equal(created.status, 201);
  assert.equal(app.repos.stock.get("mug"), 17);

  const res = app.router.handle("POST", `/orders/${created.body.id}/cancel`);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "cancelled");
  assert.equal(app.repos.stock.get("mug"), 20);
  assert.equal(app.router.handle("GET", `/orders/${created.body.id}`).body.status, "cancelled");
  const cancelled = app.services.notifier.sent.filter((m) => m.event === "order_cancelled");
  assert.deepEqual(cancelled.map((m) => m.payload), [{ orderId: created.body.id }]);
});

test("hidden: double cancel is 409 and unknown order is 404", () => {
  const app = seededApp();
  const created = app.router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "lamp", qty: 1 }] });
  app.router.handle("POST", `/orders/${created.body.id}/cancel`);
  const again = app.router.handle("POST", `/orders/${created.body.id}/cancel`);
  assert.equal(again.status, 409);
  assert.deepEqual(again.body, { error: "Order already cancelled" });
  assert.equal(app.repos.stock.get("lamp"), 8); // not released twice

  const missing = app.router.handle("POST", "/orders/ord_nope/cancel");
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "Order not found" });
});
