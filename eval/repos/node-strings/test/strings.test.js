import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalize, slugify, wordCount } from "../src/strings.js";

test("capitalize upper-cases the first letter", () => {
  assert.equal(capitalize("hello"), "Hello");
  assert.equal(capitalize(""), "");
});

test("slugify joins words with hyphens", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("wordCount counts space-separated words", () => {
  assert.equal(wordCount("one two three"), 3);
});
