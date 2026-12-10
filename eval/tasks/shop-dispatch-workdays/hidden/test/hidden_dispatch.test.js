import { test } from "node:test";
import assert from "node:assert/strict";
import { seededApp } from "./helpers.js";

function dispatchFor(now) {
  const app = seededApp({ now });
  return app.services.orderService.placeOrder({ customerId: "c1", items: [{ sku: "mug", qty: 1 }] }).dispatchDate;
}

test("hidden: dispatch is the next working day", () => {
  assert.equal(dispatchFor("2026-03-04T10:00:00Z"), "2026-03-05"); // Wed -> Thu
  assert.equal(dispatchFor("2026-03-06T10:00:00Z"), "2026-03-09"); // Fri -> Mon
  assert.equal(dispatchFor("2026-03-07T10:00:00Z"), "2026-03-09"); // Sat -> Mon
  assert.equal(dispatchFor("2026-03-08T10:00:00Z"), "2026-03-09"); // Sun -> Mon
  assert.equal(dispatchFor("2026-03-09T10:00:00Z"), "2026-03-10"); // Mon -> Tue
});
