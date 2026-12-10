import { test } from "node:test";
import assert from "node:assert/strict";
import { priceLabel } from "../src/label.js";

test("labels a price", () => {
  assert.equal(priceLabel(12), "12 EUR");
});
