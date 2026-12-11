import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Plan, TaskBrief } from "@factory/core";
import { git } from "@factory/git";
import type { DiscoveredCommand } from "@factory/repo-intel";
import type { CommandResult } from "@factory/validation";
import { lazyBaseline, withBaseTree, WorkspaceRestoreError, type GitRunner } from "../src/baseline.ts";
import { hashFiles, runOnBase, type RunContext } from "../src/context.ts";
import { executeUnits } from "../src/units.ts";

async function repo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sf-baseline-"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(dir, "a.txt"), "committed\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init"]);
  return dir;
}

const commit = async (dir: string) => {
  await git(dir, ["add", "-A"]);
  await git(dir, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "more"]);
};
const status = async (dir: string) => (await git(dir, ["status", "--porcelain=v1", "--untracked-files=all"])).stdout;
/** A git runner that fakes a failure for the given subcommands ("reset", "stash pop", …) and records every call. */
const failing = (fail: string[], calls: string[] = []): GitRunner => async (cwd, args, opts) => {
  const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c")!;
  const name = sub === "stash" ? `stash ${args[args.indexOf("stash") + 1]}` : sub;
  calls.push(name);
  if (fail.includes(name)) return { stdout: "", stderr: `simulated ${name} failure`, code: 1 };
  return git(cwd, args, opts);
};
/**
 * A change whose restore genuinely fails: it stops ignoring out.txt and creates it. On the base tree
 * out.txt is ignored again, so a file a check writes there survives the cleanup and blocks the pop.
 */
async function unrestorableChange(): Promise<string> {
  const dir = await repo();
  writeFileSync(join(dir, ".gitignore"), "out.txt\n");
  await commit(dir);
  writeFileSync(join(dir, ".gitignore"), "");
  writeFileSync(join(dir, "out.txt"), "the change\n");
  writeFileSync(join(dir, "a.txt"), "modified\n");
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

  it("with no changes, discards what fn wrote but leaves ignored files alone", async () => {
    const dir = await repo();
    writeFileSync(join(dir, ".gitignore"), "deps/\n");
    await commit(dir);
    mkdirSync(join(dir, "deps"));
    writeFileSync(join(dir, "deps", "lib.js"), "installed\n");
    await withBaseTree(dir, async () => {
      writeFileSync(join(dir, "junk.txt"), "check output\n");
      writeFileSync(join(dir, "a.txt"), "stamped by a check\n");
      writeFileSync(join(dir, "deps", "cache.json"), "{}\n");
    });
    expect(existsSync(join(dir, "junk.txt"))).toBe(false);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("committed\n");
    expect(readFileSync(join(dir, "deps", "lib.js"), "utf8")).toBe("installed\n");
    expect(existsSync(join(dir, "deps", "cache.json"))).toBe(true);
    expect(await status(dir)).toBe("");
  });

  it("restores the change exactly when fn throws, and rethrows", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "a.txt"), "modified\r\nbytes\n");
    writeFileSync(join(dir, "new.txt"), "untracked\n");
    const before = await status(dir);
    await expect(withBaseTree(dir, async () => {
      writeFileSync(join(dir, "a.txt"), "scribbled\n");
      writeFileSync(join(dir, "junk.txt"), "x\n");
      throw new Error("check crashed");
    })).rejects.toThrow("check crashed");
    expect(readFileSync(join(dir, "a.txt"))).toEqual(Buffer.from("modified\r\nbytes\n"));
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(dir, "junk.txt"))).toBe(false);
    expect(await status(dir)).toBe(before);
    expect(await stashList(dir)).toBe("");
  });

  it("keeps a tracked file the change deleted deleted", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "b.txt"), "to be deleted\n");
    await commit(dir);
    rmSync(join(dir, "b.txt"));
    writeFileSync(join(dir, "a.txt"), "modified\n");
    const seen = await withBaseTree(dir, async () => existsSync(join(dir, "b.txt")));
    expect(seen).toBe(true); // the base tree has it
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("modified\n");
    expect(await status(dir)).toBe(" M a.txt\n D b.txt\n");
  });

  it("still restores the change when discarding fn's output fails", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "a.txt"), "modified\n");
    writeFileSync(join(dir, "new.txt"), "untracked\n");
    const calls: string[] = [];
    await withBaseTree(dir, async () => "ran", failing(["reset", "clean"], calls));
    expect(calls).toEqual(expect.arrayContaining(["reset", "clean", "stash pop"]));
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("modified\n");
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("untracked\n");
    expect(await stashList(dir)).toBe("");
  });

  it("throws WorkspaceRestoreError naming the stash when the pop fails", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "a.txt"), "modified\n");
    const err = await withBaseTree(dir, async () => "ran", failing(["stash pop"])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceRestoreError);
    const stash = (await git(dir, ["rev-parse", "refs/stash"])).stdout.trim();
    expect((err as WorkspaceRestoreError).stash).toBe(stash);
    expect((err as Error).message).toContain(stash);
    expect((err as Error).message).toContain("simulated stash pop failure");
  });

  it("throws WorkspaceRestoreError when a file fn left behind blocks the restore, even if fn threw", async () => {
    const dir = await unrestorableChange();
    const err = await withBaseTree(dir, async () => {
      writeFileSync(join(dir, "out.txt"), "written by a check\n"); // ignored on the base tree
      throw new Error("check crashed");
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceRestoreError);
    expect((err as Error).message).toContain((err as WorkspaceRestoreError).stash);
    expect(await stashList(dir)).not.toBe(""); // the change is kept for recovery
  });
});

describe("a baseline check that cannot restore the change", () => {
  it("ends the unit loop with WorkspaceRestoreError instead of continuing on the base tree", async () => {
    const dir = await unrestorableChange();
    const root = mkdtempSync(join(tmpdir(), "sf-broken-"));
    // Fails on the change; on the base tree it also writes the (there ignored) out.txt.
    const check = { id: "test", kind: "test", command: `node -e "const f=require('fs'); if (!f.existsSync('out.txt')) f.writeFileSync('out.txt','base'); process.exit(1)"`, source: "package.json" } as DiscoveredCommand;
    let agentCalls = 0;
    let toolError: unknown;
    const ctx = {
      ws: dir,
      logs: join(root, "logs"),
      runId: "r1",
      checkTimeoutMs: 60_000,
      exec: { toolDir: join(root, "tools") },
      opts: { rt: { knownSecrets: [] }, contextStrategy: "p1", maxFixAttempts: 0 },
      rt: { knownSecrets: [], config: { llm: { contextWindow: 32_000 } } },
      rk: {},
      profile: { files: [] },
      checks: [check],
      baseSha: (await git(dir, ["rev-parse", "HEAD"])).stdout.trim(),
      flakyChecks: new Set<string>(),
      progress: { done: 0, total: 0 },
      unitsCommitted: 0,
      emit: () => {},
      save: () => {},
      lessonsFor: () => "",
      withToolingDetection: <T,>(fn: () => Promise<T>) => fn(),
      async agent(_spec: unknown, _prompt: string, tools?: readonly { execute: (...a: unknown[]) => Promise<unknown> }[]) {
        agentCalls++;
        // Like pi-agent-core: a tool that throws becomes an error result and the agent carries on.
        try { await tools![0]!.execute("call-1", { kind: "test" }); } catch (e) { toolError = e; }
        return { ok: true, value: { status: "done", summary: "done" }, usage: { inputTokens: 0, outputTokens: 0, invalidSubmissions: 0, reasks: 0, durationMs: 0 } };
      },
      validate: async () => { throw new Error("validate must not run after the change was lost"); },
    } as unknown as RunContext;
    const baseline = lazyBaseline((c) => runOnBase(ctx, c));
    ctx.baseline = baseline;
    const unit = { id: "U1", title: "t", intent: "i", targetFiles: [], newFiles: [], acceptanceCriteria: [] };
    const err = await executeUnits(ctx, { task: "t", brief: { summary: "s" } as unknown as TaskBrief, plan: { approach: "a", units: [unit] } as unknown as Plan, explorerRelated: [] }).catch((e: unknown) => e);
    expect(toolError).toBeInstanceOf(WorkspaceRestoreError);
    expect(err).toBe(toolError);
    expect(ctx.workspaceBroken).toBe(err);
    expect(agentCalls).toBe(1);
    // Never cached as a baseline result, and later baseline requests fail fast without touching git.
    expect(baseline.known().results).toEqual([]);
    await expect(baseline.resultFor(check)).rejects.toBe(err);
  }, 60_000);
});

describe("hashFiles", () => {
  it("hashes via stdin and maps a file it cannot read to deleted instead of throwing", async () => {
    const dir = await repo();
    writeFileSync(join(dir, "x.txt"), "x\n");
    const blob = (await git(dir, ["hash-object", "x.txt"])).stdout.trim();
    const ok = await hashFiles(dir, ["x.txt", "a.txt"]);
    expect(ok.get("x.txt")).toBe(blob);
    expect(ok.get("a.txt")).toMatch(/^[0-9a-f]{40}$/);
    const tolerant = await hashFiles(dir, ["x.txt", "vanished.txt", "a.txt"]);
    expect(tolerant.get("x.txt")).toBe(blob);
    expect(tolerant.get("vanished.txt")).toBe("deleted");
    expect(tolerant.get("a.txt")).toBe(ok.get("a.txt"));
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
