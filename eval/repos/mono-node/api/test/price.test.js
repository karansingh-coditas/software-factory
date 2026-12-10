import { test } from "node:test";
import assert from "node:assert/strict";
import { priceWithTax } from "../src/price.js";

test("adds tax", () => {
  assert.equal(priceWithTax(10, 0.2), 12);
});
