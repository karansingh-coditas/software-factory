import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectMessageStyle, fallbackMessage } from "@factory/agents";
import { git } from "@factory/git";
import {
  approveCommits,
  grantPushApproval,
  loadCommitPlan,
  loadRunState,
  mergeIntoNext,
  prePushGuard,
  pushRun,
  runTask,
  saveCommitPlan,
  saveRunState,
  validateCommitPlan,
  type RunResult,
} from "@factory/orchestrator";
import { closeMock, setup, submit, type Conversation } from "./harness.ts";

afterEach(closeMock);

const BRIEF = {
  summary: "Add formatting and text helpers",
  taskType: "feature",
  requirements: [{ id: "R1", text: "format helper", source: "user" }, { id: "R2", text: "text helper", source: "user" }],
  assumptions: [],
  questions: [],
  tier: "moderate",
  tierSignals: [],
  outOfScope: [],
};

const FORMAT_JS = ["/** Format helpers. */", "export function pct(n) {", "  return `${Math.round(n * 100)}%`;", "}", "", "export function pad(n, w) {", "  return String(n).padStart(w, \"0\");", "}", ""].join("\n");
const TEXT_JS = ["/** Text helpers. */", "export function initials(name) {", "  return name", "    .split(/\\s+/)", "    .map((p) => p[0])", "    .join(\"\");", "}", ""].join("\n");

const PLAN = {
  approach: "Two helper modules.",
  risks: [],
  units: [
    { id: "U1", title: "Add format helpers", intent: "Create src/util/format.js with pct and pad.", targetFiles: [], newFiles: ["src/util/format.js"], dependsOn: [], requirementIds: ["R1"], acceptanceCriteria: [{ id: "AC1", text: "pct(0.5) is 50%", check: "test" }] },
    { id: "U2", title: "Add text helpers", intent: "Create src/util/text.js with initials.", targetFiles: [], newFiles: ["src/util/text.js"], dependsOn: ["U1"], requirementIds: ["R2"], acceptanceCriteria: [{ id: "AC1", text: "initials('Ada Lovelace') is AL", check: "test" }] },
  ],
};

/** A run that ends awaiting approval with three planned commits: U1, U2, and the review-correction round R1. */
async function preparedRun(): Promise<{ r: RunResult; source: string; mainBefore: string }> {
  let reviews = 0;
  const s = await setup((c: Conversation) => {
    if (c.role === "triage") return submit(BRIEF);
    if (c.role === "planner") return submit(PLAN);
    if (c.role === "reviewer") {
      reviews++;
      if (reviews === 1 && c.pass === "requirements") {
        return submit({
          findings: [{ concern: "correctness", severity: "blocking", file: "src/util/format.js", problem: "pad ignores negative numbers", suggestedFix: "handle sign" }],
          coverage: [{ requirementId: "R1", status: "covered", evidence: "format.js" }, { requirementId: "R2", status: "covered", evidence: "text.js" }],
        });
      }
      return undefined;
    }
    if (/Reviewers found problems/.test(c.lastUser)) {
      if (c.toolResults.length === 0) {
        return { toolCalls: [{ name: "edit", args: { path: "src/util/format.js", edits: [{ oldText: '  return String(n).padStart(w, "0");', newText: '  const sign = n < 0 ? "-" : "";\n  return sign + String(Math.abs(n)).padStart(w, "0");' }] } }] };
      }
      if (c.toolResults.length === 1) return { toolCalls: [{ name: "write", args: { path: "docs/HELPERS.md", content: "# Helpers\n\npad() keeps the sign of negative numbers.\n" } }] };
      return submit({ unitId: "review-1", status: "done", filesChanged: ["src/util/format.js", "docs/HELPERS.md"], summary: "fixed sign, documented", testsAddedOrUpdated: [] });
    }
    const unitId = /YOUR UNIT: (U\d+)/.exec(c.lastUser)?.[1];
    if (c.toolResults.length === 0) {
      return { toolCalls: [{ name: "write", args: unitId === "U1" ? { path: "src/util/format.js", content: FORMAT_JS } : { path: "src/util/text.js", content: TEXT_JS } }] };
    }
    return submit({ unitId, status: "done", filesChanged: [unitId === "U1" ? "src/util/format.js" : "src/util/text.js"], summary: `did ${unitId}`, testsAddedOrUpdated: [] });
  }, "node-shop", ["reviewer"]);
  const r = await runTask({ source: s.source, task: "Add format and text helpers", rt: s.rt, onEvent: s.onEvent });
  return { r, source: s.source, mainBefore: s.mainBefore };
}

const fileAt = async (ws: string, rev: string, path: string) => {
  const res = await git(ws, ["show", `${rev}:${path}`], { allowFailure: true });
  return res.code === 0 ? res.stdout : null;
};

describe("P4: commit plan, approval, guarded push", { timeout: 180_000 }, () => {
  it("plans per-unit commits, composes exact trees on approval, and pushes only with a valid approval", async () => {
    const { r, source, mainBefore } = await preparedRun();
    expect(r.status, r.error).toBe("awaiting_approval");
    expect(r.commitSha).toBeUndefined();
    const ws = r.workspaceDir;
    expect((await git(ws, ["rev-parse", r.branch!])).stdout.trim()).toBe(mainBefore); // nothing committed yet

    // ── Plan: one commit per unit of work; the review-correction round is its own commit ──
    const state = loadRunState(r.runDir);
    let plan = loadCommitPlan(state);
    expect(plan.commits.map((c) => c.unitIds)).toEqual([["U1"], ["U2"], ["R1"]]);
    expect(plan.commits.map((c) => [...c.files].sort())).toEqual([["src/util/format.js"], ["src/util/text.js"], ["docs/HELPERS.md", "src/util/format.js"]]);
    expect(plan.commits.map((c) => c.subject)).toEqual(["feat: change c1", "feat: change c2", "feat: change c3"]);

    // ── User edits a message, then approves ──
    plan.commits[0]!.subject = "feat(util): add pct and pad helpers";
    plan.commits[0]!.editedByUser = true;
    saveCommitPlan(state, plan);
    const { state: committed, shas } = await approveCommits(state);
    expect(committed.status).toBe("committed");
    expect(shas).toHaveLength(3);

    const subjects = (await git(ws, ["log", "--reverse", "--format=%s", `${mainBefore}..${r.branch}`])).stdout.trim().split("\n");
    expect(subjects).toEqual(["feat(util): add pct and pad helpers", "feat: change c2", "feat: change c3"]);
    // C1 is U1 as implemented (no correction yet) without U2's file; C2 adds text.js; C3 is the correction round.
    expect(await fileAt(ws, shas[0]!, "src/util/format.js")).toBe(FORMAT_JS);
    expect(await fileAt(ws, shas[2]!, "src/util/format.js")).toContain("const sign = n < 0");
    expect(await fileAt(ws, shas[0]!, "src/util/text.js")).toBeNull();
    expect(await fileAt(ws, shas[1]!, "src/util/text.js")).toBe(TEXT_JS);
    expect(await fileAt(ws, shas[1]!, "docs/HELPERS.md")).toBeNull();
    expect(await fileAt(ws, shas[2]!, "docs/HELPERS.md")).toContain("keeps the sign");
    // The final commit is exactly the reviewed tree, and the working tree is clean.
    expect((await git(ws, ["rev-parse", `${shas[2]}^{tree}`])).stdout.trim()).toBe(committed.finalTreeSha);
    expect((await git(ws, ["status", "--porcelain"])).stdout.trim()).toBe("");
    expect((await git(ws, ["log", "-1", "--format=%B", shas[0]!])).stdout).toMatch(/Factory-Run: /);

    // ── Push: refused without a real approval; allowed once with one ──
    await expect(pushRun(committed, "not-a-token")).rejects.toThrow(/no push approval matches/);
    const token = grantPushApproval(committed, "tester");
    const { state: pushed } = await pushRun(committed, token);
    expect(pushed.status).toBe("pushed");
    expect((await git(source, ["rev-parse", `refs/heads/${r.branch}`])).stdout.trim()).toBe(shas[2]);
    expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore); // remote default branch untouched
    await expect(pushRun(pushed, token)).rejects.toThrow(/already used/);
    expect(JSON.parse(readFileSync(join(r.runDir, "approvals.json"), "utf8"))[0]).toMatchObject({ kind: "push", grantedBy: "tester" });
    expect(readFileSync(join(r.runDir, "approvals.json"), "utf8")).not.toContain(token); // only the hash is stored
  });

  it("the pre-push guard refuses tampered branches, changed remotes, stale approvals and existing remote branches", async () => {
    const { r, source } = await preparedRun();
    const { state } = await approveCommits(loadRunState(r.runDir));
    const ws = state.workspaceDir;
    const problemsWith = async (token: string, now?: Date) => (await prePushGuard(state, token, now)).problems.join("\n");

    expect(await problemsWith(grantPushApproval(state, "t"))).toBe("");

    // Expired approval.
    const old = grantPushApproval(state, "t", new Date(Date.now() - 60 * 60_000));
    expect(await problemsWith(old)).toMatch(/expired/);

    // A commit the run did not create.
    writeFileSync(join(ws, "evil.txt"), "x\n");
    await git(ws, ["add", "evil.txt"]);
    await git(ws, ["-c", "user.name=Mallory", "-c", "user.email=m@x", "commit", "-q", "-m", "sneaky"]);
    const tampered = await problemsWith(grantPushApproval(state, "t"));
    expect(tampered).toMatch(/commits this run did not create/);
    expect(tampered).toMatch(/not authored by AI Software Factory/);
    expect(tampered).toMatch(/differs from the reviewed tree/);
    await git(ws, ["reset", "-q", "--hard", state.commits!.at(-1)!]);

    // Remote URL changed since clone.
    await git(ws, ["remote", "set-url", "origin", "https://example.com/attacker/repo.git"]);
    expect(await problemsWith(grantPushApproval(state, "t"))).toMatch(/changed since clone/);
    await git(ws, ["remote", "set-url", "origin", state.remote.url!]);

    // Someone already created a different branch with the same name on the remote.
    await git(source, ["branch", state.branch, "main"]);
    expect(await problemsWith(grantPushApproval(state, "t"))).toMatch(/never overwrites remote branches/);

    // Not approved yet.
    expect(await (await prePushGuard({ ...state, status: "awaiting_approval" }, grantPushApproval(state, "t"))).problems.join("\n")).toMatch(/must be approved first/);
  });

  it("merges into the base branch and pushes it: fast-forward when it has not moved, approval bound to the target", async () => {
    const { r, source, mainBefore } = await preparedRun();
    const { state } = await approveCommits(loadRunState(r.runDir));
    await git(source, ["config", "receive.denyCurrentBranch", "ignore"]); // the fixture remote has main checked out
    const head = state.commits!.at(-1)!;

    // An approval for pushing the factory branch cannot be used to update main (and vice versa).
    const branchToken = grantPushApproval(state, "t");
    expect((await prePushGuard(state, branchToken, new Date(), undefined, "base")).problems.join("\n")).toMatch(/not for merging into the base branch/);

    const { state: pushed } = await pushRun(state, grantPushApproval(state, "t", new Date(), "base"), new Date(), undefined, "base");
    expect(pushed.pushedTo).toEqual({ target: "base", branch: "main", commit: head, merged: false });
    expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(head);
    expect((await git(source, ["rev-parse", `${head}~3`])).stdout.trim()).toBe(mainBefore); // a plain fast-forward
    expect((await git(source, ["rev-parse", "--verify", "-q", `refs/heads/${state.branch}`], { allowFailure: true })).stdout.trim()).toBe(""); // factory branch not pushed
  });

  it("merges into a base branch that moved since the run started only when it merges cleanly", async () => {
    // Moved, no conflict: a merge commit on top of the new main.
    {
      const { r, source } = await preparedRun();
      const { state } = await approveCommits(loadRunState(r.runDir));
      await git(source, ["config", "receive.denyCurrentBranch", "ignore"]);
      writeFileSync(join(source, "CHANGELOG.md"), "someone else's change\n");
      await git(source, ["add", "CHANGELOG.md"]);
      await git(source, ["-c", "user.name=Other", "-c", "user.email=o@x", "commit", "-q", "-m", "docs: changelog"]);
      const moved = (await git(source, ["rev-parse", "main"])).stdout.trim();

      const { state: pushed } = await pushRun(state, grantPushApproval(state, "t", new Date(), "base"), new Date(), undefined, "base");
      expect(pushed.pushedTo).toMatchObject({ target: "base", branch: "main", merged: true });
      const main = (await git(source, ["rev-parse", "main"])).stdout.trim();
      expect((await git(source, ["log", "-1", "--format=%P", main])).stdout.trim()).toBe(`${moved} ${state.commits!.at(-1)}`);
      expect((await git(source, ["log", "-1", "--format=%s", main])).stdout.trim()).toBe(`Merge ${state.branch} into main`);
      expect(await fileAt(source, main, "CHANGELOG.md")).toBe("someone else's change\n");
      expect(await fileAt(source, main, "src/util/format.js")).toContain("const sign = n < 0");
    }
    // Moved with a conflict: refused, nothing pushed.
    {
      const { r, source } = await preparedRun();
      const { state } = await approveCommits(loadRunState(r.runDir));
      await git(source, ["config", "receive.denyCurrentBranch", "ignore"]);
      writeFileSync(join(source, "src", "util", "format.js"), "export const pct = () => 'theirs';\n");
      await git(source, ["add", "-A"]);
      await git(source, ["-c", "user.name=Other", "-c", "user.email=o@x", "commit", "-q", "-m", "feat: their format"]);
      const moved = (await git(source, ["rev-parse", "main"])).stdout.trim();

      await expect(pushRun(state, grantPushApproval(state, "t", new Date(), "base"), new Date(), undefined, "base")).rejects.toThrow(/conflicts with this change \(src\/util\/format\.js\)/);
      expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(moved);
    }
  });

  it("validates edited plans: adjacent merges are fine, reordering and tampering are not", async () => {
    const { r } = await preparedRun();
    const state = loadRunState(r.runDir);
    const plan = loadCommitPlan(state);
    expect(validateCommitPlan(plan, state, false)).toEqual([]);

    const merged = mergeIntoNext(plan, "C1");
    expect(merged.commits.map((c) => `${c.id}:${c.unitIds.join("+")}`)).toEqual(["C1:U1+U2", "C2:R1"]);
    expect(validateCommitPlan(merged, state, false)).toEqual([]);
    expect(() => mergeIntoNext(plan, "C3")).toThrow(/last commit/);

    const reordered = { ...plan, commits: [plan.commits[1]!, plan.commits[0]!, plan.commits[2]!] };
    expect(validateCommitPlan(reordered, state, false).join(" ")).toMatch(/exactly once and in order/);
    expect(validateCommitPlan({ ...plan, finalTreeSha: "0".repeat(40) }, state, false).join(" ")).toMatch(/must equal the reviewed tree/);
    expect(validateCommitPlan({ ...plan, commits: plan.commits.map((c) => ({ ...c, subject: "" })) }, state, false).join(" ")).toMatch(/subject is empty/);

    // A merged plan composes into fewer commits with the same final tree.
    saveCommitPlan(state, merged);
    const { shas, state: done } = await approveCommits(state);
    expect(shas).toHaveLength(2);
    expect((await git(r.workspaceDir, ["rev-parse", `${shas[1]}^{tree}`])).stdout.trim()).toBe(done.finalTreeSha);
    // Approving twice is refused.
    saveRunState(done);
    await expect(approveCommits(loadRunState(r.runDir))).rejects.toThrow(/not awaiting approval/);
  });
});

describe("commit message style", () => {
  it("follows Conventional Commits when the history does (or is too short to tell)", () => {
    expect(detectMessageStyle(["Initial fixture"]).conventional).toBe(true);
    expect(detectMessageStyle(["feat: a", "fix(x): b", "chore: c", "Update readme"]).conventional).toBe(true);
    expect(detectMessageStyle(["Add login page", "Fix crash on save", "Update deps", "Refactor store"]).conventional).toBe(false);
  });

  it("builds deterministic fallback messages in the detected style", () => {
    const draft = { id: "C1", units: [{ title: "Add format helpers", intent: "Create format.js." }], files: ["a.js"], insertions: 9, deletions: 0, diffExcerpt: "" };
    expect(fallbackMessage(draft, "feature", { conventional: true, examples: [] }, false)).toEqual({ subject: "feat: add format helpers", body: "Create format.js." });
    expect(fallbackMessage(draft, "feature", { conventional: false, examples: [] }, false).subject).toBe("Add format helpers");
    expect(fallbackMessage(draft, "feature", { conventional: true, examples: [] }, true).subject).toBe("chore: address review findings");
  });
});
