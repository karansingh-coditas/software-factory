import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafeSource,
  cloneRepo,
  commitStaged,
  createWorkingBranch,
  factoryBranchName,
  git,
  inspectRepo,
  isProtectedBranch,
  slugify,
  stageAndDiff,
} from "../src/index.ts";

const ID = { name: "T", email: "t@localhost" };

async function repo(): Promise<{ origin: string; ws: string }> {
  const root = mkdtempSync(join(tmpdir(), "sf-git-"));
  const origin = join(root, "origin");
  await git(root, ["init", "-q", "-b", "main", origin]);
  writeFileSync(join(origin, "a.txt"), "a\n");
  await git(origin, ["add", "-A"]);
  await git(origin, ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "-m", "init"]);
  const ws = join(root, "ws");
  await cloneRepo(origin, ws);
  return { origin, ws };
}

describe("git service", () => {
  it("builds safe, descriptive branch names", () => {
    expect(slugify("Fix: Crash when user's name is empty!!")).toBe("fix-crash-when-users-name-is-empty");
    expect(factoryBranchName("bugfix", "Strip trailing hyphens", "20261211-101010-abc123")).toBe("factory/bugfix-strip-trailing-hyphens-abc123");
    expect(slugify("???")).toBe("task");
    expect(slugify("Fix slugify in src/strings.js")).toBe("fix-slugify-in-src-strings-js");
  });

  it("rejects option-like and ext:: sources", () => {
    expect(() => assertSafeSource("--upload-pack=touch /tmp/x")).toThrow();
    expect(() => assertSafeSource("ext::sh -c id")).toThrow();
    expect(() => assertSafeSource("https://github.com/o/r.git")).not.toThrow();
  });

  it("detects the default branch and state of a clone", async () => {
    const { ws } = await repo();
    const s = await inspectRepo(ws);
    expect(s).toMatchObject({ empty: false, defaultBranch: "main", currentBranch: "main", dirty: [], hasSubmodules: false });
  });

  it("treats main/master/develop/release/* and the default branch as protected", () => {
    for (const b of ["main", "master", "develop", "release/1.2", "trunk"]) expect(isProtectedBranch(b, "trunk"), b).toBe(true);
    expect(isProtectedBranch("factory/x", "main")).toBe(false);
  });

  it("never reuses an existing branch name", async () => {
    const { ws } = await repo();
    await git(ws, ["branch", "factory/feat-x-aaaaaa"]);
    expect(await createWorkingBranch(ws, "factory/feat-x-aaaaaa", "main")).toBe("factory/feat-x-aaaaaa-2");
    await expect(createWorkingBranch(ws, "feature/no-prefix", "main")).rejects.toThrow(/must start with factory\//);
  });

  it("commits only on factory branches and leaves repo config untouched", async () => {
    const { ws } = await repo();
    writeFileSync(join(ws, "b.txt"), "b\n");
    await stageAndDiff(ws);
    await expect(commitStaged(ws, "x", ID, "main")).rejects.toThrow(/not a factory working branch/);

    await createWorkingBranch(ws, "factory/feat-b-000001", "main");
    const { files } = await stageAndDiff(ws);
    expect(files).toEqual([{ status: "A", path: "b.txt" }]);
    const sha = await commitStaged(ws, "feat: add b\n\nbody", ID, "main");
    expect((await git(ws, ["log", "-1", "--format=%H %an %s"])).stdout.trim()).toBe(`${sha} T feat: add b`);
    expect((await git(ws, ["config", "--local", "--get", "user.name"], { allowFailure: true })).code).not.toBe(0);
  });
});
