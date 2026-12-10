import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

test("hidden: products can be filtered by name, case-insensitively", () => {
  const app = seededApp();
  const res = app.router.handle("GET", "/products?q=LAM");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((p) => p.sku), ["lamp"]);
  assert.deepEqual(app.router.handle("GET", "/products?q=zzz").body, []);
});

test("hidden: no or empty query returns everything, other routes still work", () => {
  const app = seededApp();
  assert.deepEqual(app.router.handle("GET", "/products").body.map((p) => p.sku).sort(), ["lamp", "mug"]);
  assert.deepEqual(app.router.handle("GET", "/products?q=").body.map((p) => p.sku).sort(), ["lamp", "mug"]);
  assert.equal(app.router.handle("GET", "/health?verbose=1").status, 200);
});
