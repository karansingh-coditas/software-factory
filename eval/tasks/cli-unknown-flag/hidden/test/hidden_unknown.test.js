import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli.js";

test("hidden: unknown options are rejected", () => {
  assert.deepEqual(run(["--loud"]), { code: 2, output: "Unknown option: --loud" });
  assert.deepEqual(run(["--name", "Ada", "--x", "--y"]), { code: 2, output: "Unknown option: --x" });
  assert.deepEqual(run(["--name", "Ada"]), { code: 0, output: "Hello, Ada!" });
  assert.deepEqual(run([]), { code: 0, output: "Hello, world!" });
});
