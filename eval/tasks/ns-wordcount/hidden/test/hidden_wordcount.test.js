import { test } from "node:test";
import assert from "node:assert/strict";
import { wordCount } from "../src/strings.js";

test("hidden: wordCount handles whitespace", () => {
  assert.equal(wordCount(""), 0);
  assert.equal(wordCount("   "), 0);
  assert.equal(wordCount("  one\ttwo\n three  "), 3);
  assert.equal(wordCount("one two three"), 3);
});
