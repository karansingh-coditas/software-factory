import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";

function app() {
  let t = Date.parse("2026-03-04T10:00:00Z");
  const a = createApp({ clock: () => new Date((t += 60_000)) });
  a.repos.products.add({ sku: "mug", name: "Mug", price: 12.5, weightKg: 0.4 });
  a.repos.stock.set("mug", 50);
  a.repos.customers.add({ id: "c1", name: "Ada", region: "US" });
  a.repos.customers.add({ id: "c2", name: "Bo", region: "EU" });
  a.repos.customers.add({ id: "c3", name: "Cy", region: "UK" });
  return a;
}

test("hidden: lists a customer's orders newest first", () => {
  const a = app();
  const first = a.router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "mug", qty: 1 }] }).body;
  a.router.handle("POST", "/orders", { customerId: "c2", items: [{ sku: "mug", qty: 1 }] });
  const second = a.router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "mug", qty: 2 }] }).body;

  const res = a.router.handle("GET", "/customers/c1/orders");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((o) => o.id), [second.id, first.id]);
  assert.deepEqual(a.router.handle("GET", "/customers/c3/orders"), { status: 200, body: [] });
});

test("hidden: unknown customer is 404", () => {
  const res = app().router.handle("GET", "/customers/nobody/orders");
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: "Customer not found" });
});
