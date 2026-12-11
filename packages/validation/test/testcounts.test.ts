import { describe, expect, it } from "vitest";
import { parseTestCounts } from "../src/index.ts";

describe("parseTestCounts (runner summaries → passed/failed/total)", () => {
  it.each([
    ["node:test", "ok 1 - a\n# tests 16\n# suites 2\n# pass 14\n# fail 2\n# cancelled 0", { passed: 14, failed: 2, total: 16 }],
    ["node:test (spec reporter)", "ℹ tests 5\nℹ suites 0\nℹ pass 5\nℹ fail 0\n", { passed: 5, failed: 0, total: 5 }],
    ["jest", "Test Suites: 1 failed, 3 passed, 4 total\nTests:       2 failed, 14 passed, 16 total\nSnapshots:   0 total", { passed: 14, failed: 2, total: 16 }],
    ["vitest", " Test Files  1 failed | 3 passed (4)\n      Tests  2 failed | 14 passed (16)\n   Start at  10:00:00", { passed: 14, failed: 2, total: 16 }],
    ["vitest (coloured)", "\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m9 passed\x1b[39m\x1b[22m\x1b[90m (9)\x1b[39m", { passed: 9, failed: 0, total: 9 }],
    ["mocha", "  14 passing (25ms)\n  2 failing\n", { passed: 14, failed: 2, total: 16 }],
    ["pytest", "tests/test_x.py ..F\n========= 1 failed, 2 passed in 0.12s =========", { passed: 2, failed: 1, total: 3 }],
    ["pytest (all pass)", "============== 7 passed in 0.31s ==============", { passed: 7, failed: 0, total: 7 }],
    ["pytest -q (no border)", "....... [100%]\n229 passed, 1 warning in 6.05s", { passed: 229, failed: 0, total: 229 }],
    ["pytest -q (failures)", "FAILED tests/test_x.py::test_b\n2 failed, 14 passed, 1 error in 0.40s", { passed: 14, failed: 3, total: 17 }],
    ["cargo", "test result: ok. 3 passed; 0 failed; 0 ignored\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored", { passed: 4, failed: 1, total: 5 }],
    ["maven", "[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n[ERROR] Tests run: 10, Failures: 1, Errors: 1, Skipped: 2", { passed: 6, failed: 2, total: 8 }],
    ["dotnet", "Failed!  - Failed:     2, Passed:    14, Skipped:     0, Total:    16, Duration: 1 s", { passed: 14, failed: 2, total: 16 }],
    ["go test -v", "=== RUN   TestA\n--- PASS: TestA (0.00s)\n=== RUN   TestB\n--- FAIL: TestB (0.00s)\nFAIL", { passed: 1, failed: 1, total: 2 }],
  ])("%s", (_name, output, expected) => {
    expect(parseTestCounts(output)).toEqual(expected);
  });

  it("returns undefined for output it does not recognise", () => {
    expect(parseTestCounts("build ok\nall good")).toBeUndefined();
  });
});
