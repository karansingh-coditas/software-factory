import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafeBranchName,
  assertSafeSource,
  checkoutBranch,
  listRemoteBranches,
  changedBetween,
  restoreWorkspace,
  snapshotWorkspace,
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
    expect(factoryBranchName("bugfix", "Strip trailing hyphens")).toBe("factory/fix/strip-trailing-hyphens");
    expect(factoryBranchName("feature", "Add `%` as a binary modulo operator in the backend evaluator")).toBe("factory/enha/add-as-a-binary");
    expect(factoryBranchName("feature", "Modulus operator")).toBe("factory/enha/modulus-operator");
    expect(factoryBranchName("new_project", "basic crud")).toBe("factory/new/basic-crud");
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

  it("snapshots units on private refs without moving the branch, and restores them", async () => {
    const { ws } = await repo();
    await createWorkingBranch(ws, "factory/feat-snap-000001", "main");
    const head = (await git(ws, ["rev-parse", "HEAD"])).stdout.trim();

    writeFileSync(join(ws, "a.txt"), "a changed\n");
    writeFileSync(join(ws, "new.txt"), "new\n");
    const u1 = await snapshotWorkspace(ws, "run1", "U1", head, ID);
    expect(u1.ref).toBe("refs/factory/run1/U1");
    expect((await git(ws, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head); // branch did not move
    expect((await git(ws, ["status", "--porcelain"])).stdout).toContain("new.txt"); // working tree untouched
    expect(await changedBetween(ws, head, u1.commit)).toEqual([{ status: "M", path: "a.txt" }, { status: "A", path: "new.txt" }]);

    // A failed unit 2 makes a mess; restoring U1 removes it exactly.
    writeFileSync(join(ws, "a.txt"), "broken\n");
    writeFileSync(join(ws, "junk.txt"), "junk\n");
    await restoreWorkspace(ws, u1.commit);
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("a changed\n");
    expect(existsSync(join(ws, "junk.txt"))).toBe(false);
    expect(existsSync(join(ws, "new.txt"))).toBe(true);

    await restoreWorkspace(ws, head);
    expect((await git(ws, ["status", "--porcelain"])).stdout.trim()).toBe("");
    await expect(snapshotWorkspace(ws, "run1", "../evil", head, ID)).rejects.toThrow(/Invalid snapshot label/);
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

  it("lists branches without cloning, default first, and checks a chosen one out", async () => {
    const { origin, ws } = await repo();
    await git(origin, ["branch", "feature/x"]);
    await git(origin, ["branch", "alpha"]);
    expect(await listRemoteBranches(origin)).toEqual({ defaultBranch: "main", branches: ["main", "alpha", "feature/x"] });

    await git(ws, ["fetch", "-q", "origin"]);
    await checkoutBranch(ws, "feature/x");
    expect((await inspectRepo(ws)).currentBranch).toBe("feature/x");
    expect((await inspectRepo(ws)).defaultBranch).toBe("main");
    await expect(checkoutBranch(ws, "missing")).rejects.toThrow(/does not exist/);
    for (const bad of ["-x", "a..b", "a b", "x.lock", ""]) expect(() => assertSafeBranchName(bad)).toThrow();

    const empty = join(mkdtempSync(join(tmpdir(), "sf-git-")), "e");
    await git(tmpdir(), ["init", "-q", "-b", "main", empty]);
    expect(await listRemoteBranches(empty)).toEqual({ defaultBranch: null, branches: [] });
    await expect(listRemoteBranches("--upload-pack=x")).rejects.toThrow(/suspicious/);
  });
});
