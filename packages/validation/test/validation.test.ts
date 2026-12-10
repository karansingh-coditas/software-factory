import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDiffHygiene, compareToBaseline, runCommand, scrubbedEnv, type CommandResult } from "../src/index.ts";

const res = (kind: CommandResult["kind"], exitCode: number): CommandResult => ({ kind, command: kind, exitCode, timedOut: false, durationMs: 1, outputTail: "" });

describe("scrubbedEnv", () => {
  it("keeps PATH-like basics and drops secrets", () => {
    const env = scrubbedEnv({ PATH: "/bin", HOME: "/h", GITHUB_TOKEN: "x", LLM_API_KEY: "y", AWS_SECRET_ACCESS_KEY: "z" });
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/h");
    expect(env.CI).toBe("true");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

describe("runCommand", () => {
  it("captures exit codes and output", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-val-"));
    const r = await runCommand({ kind: "test", command: 'node -e "console.log(42); process.exit(3)"', source: "t" }, { cwd, timeoutMs: 30_000 });
    expect(r.exitCode).toBe(3);
    expect(r.outputTail).toContain("42");
  });

  it("does not leak the parent's secrets into commands", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-val-"));
    process.env.SF_TEST_SECRET_TOKEN = "leaky";
    try {
      const r = await runCommand({ kind: "test", command: 'node -e "console.log(process.env.SF_TEST_SECRET_TOKEN ?? \'absent\')"', source: "t" }, { cwd, timeoutMs: 30_000 });
      expect(r.outputTail.trim()).toBe("absent");
    } finally {
      delete process.env.SF_TEST_SECRET_TOKEN;
    }
  });

  it("kills commands that exceed the timeout", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-val-"));
    const r = await runCommand({ kind: "test", command: 'node -e "setTimeout(() => {}, 60000)"', source: "t" }, { cwd, timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
  });
});

describe("compareToBaseline", () => {
  it("only blames the change for checks that passed before", () => {
    const v = compareToBaseline(
      { results: [res("build", 0), res("lint", 1), res("test", 0)] },
      { results: [res("build", 0), res("lint", 1), res("test", 1)] },
    );
    expect(v.comparisons.map((c) => c.verdict)).toEqual(["ok", "still_failing", "new_failure"]);
    expect(v.ok).toBe(false);
    expect(compareToBaseline({ results: [res("test", 1)] }, { results: [res("test", 0)] }).comparisons[0]!.verdict).toBe("fixed");
  });
});

describe("checkDiffHygiene", () => {
  const isTestFile = (p: string) => p.startsWith("test/");
  it("flags credentials, conflict markers and deleted tests", () => {
    const patch = [
      "diff --git a/src/a.js b/src/a.js",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "@@ -1 +1,3 @@",
      '+const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";',
      "+<<<<<<< HEAD",
      "+ok",
    ].join("\n");
    const f = checkDiffHygiene(patch, [{ status: "M", path: "src/a.js" }, { status: "D", path: "test/a.test.js" }], { isTestFile });
    expect(f.map((x) => x.rule).sort()).toEqual(["conflict_marker", "deleted_test", "secret"]);
  });
  it("passes a clean diff", () => {
    const patch = "diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n";
    expect(checkDiffHygiene(patch, [{ status: "M", path: "src/a.js" }], { isTestFile })).toEqual([]);
  });
});
