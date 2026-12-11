import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "@factory/git";
import type { DiscoveredCommand } from "@factory/repo-intel";
import type { CommandResult } from "@factory/validation";
import { lazyBaseline, withBaseTree } from "../src/baseline.ts";

async function repo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sf-baseline-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(dir, "a.txt"), "committed\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init"]);
  return dir;
}

const stashList = async (dir: string) => (await git(dir, ["stash", "list"])).stdout.trim();
const cmd = (id: string): DiscoveredCommand => ({ id, kind: "test", command: `run ${id}`, source: "package.json" }) as DiscoveredCommand;
const result = (id: string, exitCode: number): CommandResult => ({ id, kind: "test", command: `run ${id}`, exitCode, timedOut: false, durationMs: 1, outputTail: "" }) as CommandResult;

describe("withBaseTree", () => {
  it("runs fn on the committed tree and restores the change afterwards", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "a.txt"), "modified\n");
    writeFileSync(join(dir, "new.txt"), "untracked\n");
    const seen = await withBaseTree(dir, async () => {
      const inside = { a: readFileSync(join(dir, "a.txt"), "utf8"), hasNew: existsSync(join(dir, "new.txt")) };
      writeFileSync(join(dir, "junk.txt"), "check output\n");
      writeFileSync(join(dir, "a.txt"), "stamped by a check\n");
      return inside;
    });
    expect(seen).toEqual({ a: "committed\n", hasNew: false });
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("modified\n");
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(dir, "junk.txt"))).toBe(false);
    expect(await stashList(dir)).toBe("");
  });

  it("just runs fn when there are no changes", async () => {
    const dir = await repo();
    let calls = 0;
    await withBaseTree(dir, async () => { calls++; });
    expect(calls).toBe(1);
    expect(await stashList(dir)).toBe("");
  });
});

describe("lazyBaseline", () => {
  it("runs each check on the base at most once and reports only what was asked", async () => {
    const calls: string[] = [];
    const b = lazyBaseline(async (c) => {
      calls.push(c.id);
      return result(c.id, c.id === "test" ? 1 : 0);
    });
    await b.resultFor(cmd("test"));
    await b.resultFor(cmd("test"));
    await b.resultFor(cmd("lint"));
    expect(calls).toEqual(["test", "lint"]);
    expect(b.failures()).toEqual(["test"]);
    expect(b.known().results.map((r) => r.id).sort()).toEqual(["lint", "test"]);
  });
});
