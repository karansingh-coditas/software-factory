import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { run } from "../src/cli.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("hidden: --version prints package version", () => {
  assert.deepEqual(run(["--version"]), { code: 0, output: version });
  assert.deepEqual(run(["--name", "Ada", "--version"]), { code: 0, output: version });
  assert.deepEqual(run(["--name", "Ada"]), { code: 0, output: "Hello, Ada!" });
});
