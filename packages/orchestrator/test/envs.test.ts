import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireProjectEnv, envKey, pruneProjectEnvs } from "../src/envs.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "envs-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe("envKey", () => {
  it("is stable across case/slashes for local paths on win32", () => {
    if (process.platform !== "win32") return;
    expect(envKey(["C:", "Work", "Repo"].join(String.fromCharCode(92)))).toBe(envKey("c:/work/repo/"));
  });
  it("normalizes URLs", () => {
    const a = envKey("https://u:tok@GitHub.com/a/orderAuto.git");
    expect(a).toBe(envKey("https://github.com/a/orderAuto"));
    expect(a.startsWith("orderAuto-")).toBe(true);
  });
  it("treats scp-style sources like URLs and ignores cwd", () => {
    const a = envKey("git@GitHub.com:a/orderAuto.git");
    expect(a).toBe(envKey("https://github.com/a/orderAuto"));
    expect(a.startsWith("orderAuto-")).toBe(true);
    const orig = process.cwd();
    const other = mkdtempSync(join(tmpdir(), "cwd-"));
    try {
      process.chdir(other);
      expect(envKey("git@GitHub.com:a/orderAuto.git")).toBe(a);
    } finally {
      process.chdir(orig);
      rmSync(other, { recursive: true, force: true });
    }
  });
  it("differs for same basename in different places", () => {
    expect(envKey(join(home, "x", "app"))).not.toBe(envKey(join(home, "y", "app")));
  });
});

describe("acquireProjectEnv", () => {
  it("locks, falls back while held, and re-acquires after release", () => {
    const src = "https://github.com/a/b";
    const key = envKey(src);
    const a = acquireProjectEnv(home, src, "r1", join(home, "fb"));
    expect(a.shared).toBe(true);
    expect(a.dir).toBe(join(home, "envs", key));
    expect(JSON.parse(readFileSync(join(a.dir, "meta.json"), "utf8")).lastUsedAt).toBeTruthy();
    const b = acquireProjectEnv(home, src, "r2", join(home, "fb"));
    expect(b.shared).toBe(false);
    expect(b.dir).toBe(join(home, "fb"));
    a.release();
    expect(acquireProjectEnv(home, src, "r3", join(home, "fb")).shared).toBe(true);
  });
  it("replaces a stale lock", () => {
    const src = "https://github.com/a/stale";
    const dir = join(home, "envs", envKey(src));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".lock"), JSON.stringify({ runId: "old", pid: 999999, at: Date.now() }));
    expect(acquireProjectEnv(home, src, "r1", join(home, "fb")).shared).toBe(true);
  });
  it("removes its own lock when meta.json cannot be written", () => {
    const src = "https://github.com/a/nometa";
    const dir = join(home, "envs", envKey(src));
    mkdirSync(join(dir, "meta.json"), { recursive: true }); // a directory: writing the file fails
    const env = acquireProjectEnv(home, src, "r1", join(home, "fb"));
    expect(env.shared).toBe(false);
    expect(env.dir).toBe(join(home, "fb"));
    expect(existsSync(join(dir, ".lock"))).toBe(false);
  });
});

describe("pruneProjectEnvs", () => {
  it("removes only old unlocked envs", () => {
    const day = 86_400_000;
    const mk = (name: string, ageDays: number, locked = false) => {
      const d = join(home, "envs", name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "meta.json"), JSON.stringify({ source: name, lastUsedAt: new Date(Date.now() - ageDays * day).toISOString() }));
      if (locked) writeFileSync(join(d, ".lock"), JSON.stringify({ runId: "x", pid: process.pid, at: Date.now() }));
    };
    mk("A-1", 61); mk("B-2", 59); mk("C-3", 61, true);
    expect(pruneProjectEnvs(home)).toEqual(["A-1"]);
    expect(existsSync(join(home, "envs", "B-2"))).toBe(true);
    expect(existsSync(join(home, "envs", "C-3"))).toBe(true);
    expect(existsSync(join(home, "envs", "A-1"))).toBe(false);
  });
});
