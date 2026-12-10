import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney, round2, sum } from "../src/domain/money.js";

test("round2 rounds to cents", () => {
  assert.equal(round2(1.005), 1.01);
  assert.equal(sum([0.1, 0.2]), 0.3);
});

test("formatMoney appends the currency", () => {
  assert.equal(formatMoney(3), "3.00 USD");
});
