import { test } from "node:test";
import assert from "node:assert/strict";
import { wordFrequencies } from "../src/index.js";

test("counts words case-insensitively", () => {
  assert.deepEqual(wordFrequencies("The cat and the hat"), { the: 2, cat: 1, and: 1, hat: 1 });
});

test("punctuation separates words, apostrophes do not", () => {
  assert.deepEqual(wordFrequencies("Don't stop -- don't, STOP!"), { "don't": 2, stop: 2 });
});

test("digits are part of words", () => {
  assert.deepEqual(wordFrequencies("route66 route66 a1"), { route66: 2, a1: 1 });
});

test("empty input", () => {
  assert.deepEqual(wordFrequencies(""), {});
  assert.deepEqual(wordFrequencies("   \n\t "), {});
});
