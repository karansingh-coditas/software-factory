import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/strings.js";

test("hidden: truncate", () => {
  assert.equal(truncate("hello world", 5), "hell…");
  assert.equal(truncate("hello", 5), "hello");
  assert.equal(truncate("hi", 5), "hi");
  assert.equal(truncate("abcdef", 6), "abcdef");
  assert.equal(truncate("abcdefg", 6).length, 6);
});
