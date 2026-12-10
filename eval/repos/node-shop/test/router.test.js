import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("health endpoint reports ok", () => {
  const res = seededApp().router.handle("GET", "/health");
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test("orders can be created and fetched over the router", () => {
  const app = seededApp();
  const created = app.router.handle("POST", "/orders", { customerId: "c1", items: [{ sku: "mug", qty: 1 }] });
  assert.equal(created.status, 201);
  assert.equal(app.router.handle("GET", `/orders/${created.body.id}`).status, 200);
});

test("unknown routes are 404", () => {
  assert.equal(seededApp().router.handle("GET", "/nope").status, 404);
});
