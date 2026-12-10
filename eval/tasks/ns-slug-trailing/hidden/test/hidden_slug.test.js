import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/strings.js";

test("hidden: no trailing or leading hyphens", () => {
  assert.equal(slugify("Hello World!"), "hello-world");
  assert.equal(slugify("--Hi there--"), "hi-there");
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("a b c"), "a-b-c");
});
