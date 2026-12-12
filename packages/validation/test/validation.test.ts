import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDiffHygiene, compareToBaseline, runChecks, runCommand, scrubbedEnv, type CommandResult } from "../src/index.ts";

const res = (kind: CommandResult["kind"], exitCode: number): CommandResult => ({ id: kind, kind, command: kind, exitCode, timedOut: false, durationMs: 1, outputTail: "" });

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

  it("kills a command when its signal aborts, and skips commands already cancelled", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-val-"));
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 500);
    const r = await runCommand({ kind: "test", command: 'node -e "setTimeout(() => {}, 60000)"', source: "t" }, { cwd, timeoutMs: 60_000, signal: ac.signal });
    expect(r).toMatchObject({ aborted: true, timedOut: false });
    expect(Date.now() - started).toBeLessThan(30_000);

    const skipped = await runCommand({ kind: "test", command: 'node -e "process.exit(0)"', source: "t" }, { cwd, timeoutMs: 60_000, signal: ac.signal });
    expect(skipped).toMatchObject({ aborted: true, exitCode: null, durationMs: 0 });
    const checks = await runChecks([{ id: "test", kind: "test", command: 'node -e "process.exit(0)"', source: "t", cwd: "" }], { cwd, timeoutMs: 60_000, label: "x", signal: ac.signal });
    expect(checks.results).toEqual([]);
  });
});

describe("runChecks across projects", () => {
  it("runs every project's checks in its own folder, and compares by check id", async () => {
    const ws = mkdtempSync(join(tmpdir(), "sf-mono-"));
    for (const dir of ["api", "web"]) mkdirSync(join(ws, dir));
    writeFileSync(join(ws, "api", "marker"), "api");
    writeFileSync(join(ws, "web", "marker"), "web");
    const cat = 'node -e "process.stdout.write(require(\'fs\').readFileSync(\'marker\',\'utf8\'))"';
    const commands = [
      { id: "web:test", kind: "test" as const, command: cat, source: "t", cwd: "web" },
      { id: "api:test", kind: "test" as const, command: cat, source: "t", cwd: "api", env: { SF_ONLY_HERE: "1" } },
      { id: "api:build", kind: "build" as const, command: "node -e \"process.exit(process.env.SF_ONLY_HERE ? 1 : 0)\"", source: "t", cwd: "api" },
    ];
    const run = await runChecks(commands, { cwd: ws, timeoutMs: 30_000, label: "x" });
    expect(run.results.map((r) => `${r.id}=${r.outputTail || r.exitCode}`)).toEqual(["api:build=0", "api:test=api", "web:test=web"]);
    // Same kind, different projects: each compares with its own baseline.
    const base = { results: run.results.map((r) => (r.id === "web:test" ? { ...r, exitCode: 1 } : r)) };
    const now = { results: run.results.map((r) => (r.id === "api:test" ? { ...r, exitCode: 1 } : r)) };
    expect(compareToBaseline(base, now).comparisons.map((c) => `${c.id}:${c.verdict}`)).toEqual(["api:build:ok", "api:test:new_failure", "web:test:fixed"]);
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
