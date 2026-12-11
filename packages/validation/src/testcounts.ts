/**
 * Test counts from a test runner's summary output (best effort, for progress reports; never used to
 * decide pass/fail, which stays exit-code based). Recognises the summary lines of node:test, Jest,
 * Vitest, Mocha, pytest, cargo test, Maven/Gradle (Surefire), dotnet test and go test -v.
 */
export interface TestCounts {
  passed: number;
  failed: number;
  total: number;
}

// Colour codes would split "14 passed" into pieces.
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const num = (m: RegExpMatchArray | null, i = 1) => (m ? Number(m[i]) : undefined);
const last = (re: RegExp, s: string) => [...s.matchAll(re)].at(-1) ?? null;
const counts = (passed: number, failed: number, total = passed + failed): TestCounts => ({ passed, failed, total: Math.max(total, passed + failed) });

export function parseTestCounts(output: string): TestCounts | undefined {
  const s = plain(output);

  // node:test (TAP summary): "# tests 16" "# pass 14" "# fail 2"
  const nodeTotal = num(last(/^#?\s*ℹ?\s*tests (\d+)\s*$/gm, s));
  const nodePass = num(last(/^#?\s*ℹ?\s*pass (\d+)\s*$/gm, s));
  if (nodeTotal !== undefined && nodePass !== undefined) return counts(nodePass, num(last(/^#?\s*ℹ?\s*fail (\d+)\s*$/gm, s)) ?? nodeTotal - nodePass, nodeTotal);

  // Jest: "Tests:       2 failed, 14 passed, 16 total"
  const jest = last(/^Tests:\s+(.*?\d+ total)/gm, s);
  if (jest) {
    const t = jest[1]!;
    return counts(num(/(\d+) passed/.exec(t)) ?? 0, num(/(\d+) failed/.exec(t)) ?? 0, num(/(\d+) total/.exec(t)) ?? 0);
  }

  // Vitest: "      Tests  2 failed | 14 passed (16)"
  const vitest = last(/^\s*Tests\s+(.*?)\((\d+)\)\s*$/gm, s);
  if (vitest) return counts(num(/(\d+) passed/.exec(vitest[1]!)) ?? 0, num(/(\d+) failed/.exec(vitest[1]!)) ?? 0, Number(vitest[2]));

  // Mocha: "  14 passing (20ms)" "  2 failing"
  const mochaPass = num(last(/^\s*(\d+) passing\b/gm, s));
  if (mochaPass !== undefined) return counts(mochaPass, num(last(/^\s*(\d+) failing\b/gm, s)) ?? 0);

  // cargo: "test result: FAILED. 14 passed; 2 failed; 0 ignored" (one line per test binary: sum them)
  const cargo = [...s.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed/gm)];
  if (cargo.length) return counts(cargo.reduce((n, m) => n + Number(m[1]), 0), cargo.reduce((n, m) => n + Number(m[2]), 0));

  // Maven Surefire / Gradle: "Tests run: 16, Failures: 1, Errors: 1, Skipped: 0" (last line is the total)
  const surefire = last(/Tests run: (\d+), Failures: (\d+), Errors: (\d+)(?:, Skipped: (\d+))?/g, s);
  if (surefire) {
    const [run, fail, err, skip] = [1, 2, 3, 4].map((i) => Number(surefire[i] ?? 0));
    return counts(run! - fail! - err! - skip!, fail! + err!, run! - skip!);
  }

  // dotnet test: "Failed!  - Failed:     2, Passed:    14, Skipped:     0, Total:    16"
  const dotnet = last(/Failed:\s+(\d+), Passed:\s+(\d+), Skipped:\s+(\d+), Total:\s+(\d+)/g, s);
  if (dotnet) return counts(Number(dotnet[2]), Number(dotnet[1]), Number(dotnet[4]) - Number(dotnet[3]));

  // pytest: "===== 2 failed, 14 passed in 0.31s =====", and with -q no border: "229 passed, 1 warning in 6.05s"
  const pytest = last(/^(?:=+ )?(\d+ \w+(?:, \d+ \w+)*) in [\d.]+s\b/gm, s);
  if (pytest) {
    const t = pytest[1]!;
    return counts(num(/(\d+) passed/.exec(t)) ?? 0, (num(/(\d+) failed/.exec(t)) ?? 0) + (num(/(\d+) errors?/.exec(t)) ?? 0));
  }

  // go test -v: one "--- PASS:" / "--- FAIL:" line per test
  const goPass = (s.match(/^\s*--- PASS: /gm) ?? []).length;
  const goFail = (s.match(/^\s*--- FAIL: /gm) ?? []).length;
  if (goPass + goFail > 0) return counts(goPass, goFail);

  return undefined;
}
