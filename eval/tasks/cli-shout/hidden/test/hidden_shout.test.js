import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.js";

test("hidden: --shout", () => {
  assert.deepEqual(run(["--name", "Ada", "--shout"]), { code: 0, output: "HELLO, ADA!" });
  assert.deepEqual(run(["--shout"]), { code: 0, output: "HELLO, WORLD!" });
  assert.deepEqual(run(["--name", "Ada"]), { code: 0, output: "Hello, Ada!" });
});
