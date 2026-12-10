import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("hidden: more than 10 units of a product is rejected without side effects", () => {
  const app = seededApp();
  assert.throws(() => app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "mug", qty: 11 }] }), /At most 10 units per product/);
  assert.equal(app.repos.stock.get("mug"), 20);
  assert.equal(app.repos.orders.all().length, 0);
  const ok = app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "mug", qty: 10 }] });
  assert.equal(ok.status, "placed");
});

test("hidden: over HTTP the limit is a 400", () => {
  const res = seededApp().router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "mug", qty: 12 }] });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "At most 10 units per product" });
});
