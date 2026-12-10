import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.js";

test("greets the world by default", () => {
  assert.deepEqual(run([]), { code: 0, output: "Hello, world!" });
});

test("greets by name", () => {
  assert.deepEqual(run(["--name", "Ada"]), { code: 0, output: "Hello, Ada!" });
});
