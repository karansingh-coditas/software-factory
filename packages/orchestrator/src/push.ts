/**
 * Guarded push (BLUEPRINT §11.5). Pushing always needs an explicit, single-use, short-lived approval
 * token issued to a human, and a deterministic pre-push guard that no prompt or agent can talk past.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSafeBranchName,
  commitsBetween,
  FACTORY_BRANCH_PREFIX,
  fetchRemoteBranch,
  git,
  isAncestor,
  isProtectedBranch,
  mergeCommits,
  pushBranchUnguarded,
  pushCommitToBranch,
  remoteBranchHead,
  remoteUrl,
  treeOf,
  type GitAuth,
} from "@factory/git";
import { saveRunState, type RunState } from "./state.ts";
import { audit, homeOfRunDir } from "./audit.ts";

export const APPROVAL_TTL_MS = 15 * 60_000;

/**
 * Where a push goes: "branch" pushes the factory/ branch (for a pull request); "base" lands the commits
 * on the branch the run started from (e.g. main) and pushes that branch.
 */
export type PushTarget = "branch" | "base";

/** The branch a "base" push updates: the one the run started from (older runs: the default branch). */
export const baseBranchOf = (state: RunState): string | null => state.baseBranch ?? state.defaultBranch ?? null;

/** The branch name a human types to confirm a push to `target`. */
export const pushTargetBranch = (state: RunState, target: PushTarget): string | null => (target === "base" ? baseBranchOf(state) : state.branch);

interface ApprovalRecord {
  kind: "push";
  /** Absent in older approvals: "branch". An approval is valid only for the target it was granted for. */
  target?: PushTarget;
  tokenHash: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  consumedAt?: string;
}

const approvalsFile = (state: RunState) => join(state.runDir, "approvals.json");
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

function readApprovals(state: RunState): ApprovalRecord[] {
  const f = approvalsFile(state);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as ApprovalRecord[]) : [];
}

/** Record a human's push approval for `target`. Returns the token (shown once; only its hash is stored). */
export function grantPushApproval(state: RunState, grantedBy: string, now = new Date(), target: PushTarget = "branch"): string {
  const token = randomBytes(24).toString("hex");
  const records = readApprovals(state);
  records.push({ kind: "push", target, tokenHash: hash(token), grantedBy, grantedAt: now.toISOString(), expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString() });
  writeFileSync(approvalsFile(state), JSON.stringify(records, null, 2) + "\n");
  audit(homeOfRunDir(state.runDir), { actor: grantedBy, action: "push.approve", runId: state.runId, detail: { target, branch: pushTargetBranch(state, target), remote: state.remote.url } });
  return token;
}

/** What a "base" push will do, decided against the remote's current base branch. */
export interface BasePushPlan {
  branch: string;
  /** The remote base branch's head when checked (null: the remote has no such branch yet). */
  remoteHead: string | null;
  /** fast-forward: the base moves to the factory commits. merge: the base moved since the run started, so a merge commit joins them. */
  kind: "fast-forward" | "merge";
  /** The commit the remote base branch will point at. */
  commit: string;
}

export interface GuardResult {
  ok: boolean;
  problems: string[];
  /** Remote already has exactly this head: nothing to push. */
  alreadyPushed: boolean;
  /** For a "base" push: how the commits land on the base branch. */
  basePlan?: BasePushPlan;
}

/** Every check must pass. Verification only; consumes nothing (a "base" push may create an unreferenced merge commit). */
export async function prePushGuard(state: RunState, token: string, now = new Date(), auth?: GitAuth, target: PushTarget = "branch"): Promise<GuardResult> {
  const problems: string[] = [];
  const ws = state.workspaceDir;

  const record = readApprovals(state).find((r) => r.kind === "push" && r.tokenHash === hash(token));
  if (!record) problems.push("no push approval matches this token");
  else if (record.consumedAt) problems.push("this push approval was already used");
  else if (Date.parse(record.expiresAt) < now.getTime()) problems.push("this push approval has expired; approve again");
  else if ((record.target ?? "branch") !== target) problems.push(`this approval is for ${record.target === "base" ? "merging into the base branch" : "pushing the factory branch"}, not for ${target === "base" ? "merging into the base branch" : "pushing the factory branch"}`);

  if (state.status !== "committed" && state.status !== "pushed") problems.push(`run is ${state.status}; commits must be approved first`);
  if (state.hygieneBlocking) problems.push("diff hygiene found a likely secret or conflict marker");
  if (!state.branch.startsWith(FACTORY_BRANCH_PREFIX)) problems.push(`branch ${state.branch} is not a factory/ branch`);
  if (isProtectedBranch(state.branch, state.defaultBranch)) problems.push(`branch ${state.branch} is protected or the default branch`);

  const head = (await git(ws, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFailure: true })).stdout.trim();
  if (head !== state.branch) problems.push(`workspace is on ${head || "a detached HEAD"}, not ${state.branch}`);

  const url = await remoteUrl(ws, state.remote.name);
  if (!url || url !== state.remote.url) problems.push(`remote ${state.remote.name} is ${url ?? "missing"}, expected ${state.remote.url} (changed since clone)`);

  // Exactly the commits this run created, on top of the base, ending in the reviewed tree.
  const branchHead = (await git(ws, ["rev-parse", "--verify", "-q", `refs/heads/${state.branch}`], { allowFailure: true })).stdout.trim();
  const commits = branchHead ? await commitsBetween(ws, state.baseSha, branchHead) : [];
  const expected = state.commits ?? [];
  if (commits.map((c) => c.sha).join(",") !== expected.join(",")) problems.push("the branch contains commits this run did not create (or is missing some)");
  const identity = `${state.identity.name} <${state.identity.email}>`;
  if (commits.some((c) => c.author !== identity)) problems.push(`a commit is not authored by ${identity}`);
  if (branchHead && (await treeOf(ws, branchHead)) !== state.finalTreeSha) problems.push("the branch tree differs from the reviewed tree");

  let alreadyPushed = false;
  if (target === "base") {
    const base = baseBranchOf(state);
    if (!base) problems.push("the run has no base branch to merge into");
    else if (base.startsWith(FACTORY_BRANCH_PREFIX)) problems.push(`the base branch ${base} is a factory branch`);
    if (problems.length || !base || !branchHead) return { ok: false, problems, alreadyPushed };
    assertSafeBranchName(base);
    const plan = await planBasePush(ws, state, base, branchHead, auth);
    if ("problem" in plan) return { ok: false, problems: [plan.problem], alreadyPushed };
    if ("alreadyPushed" in plan) return { ok: true, problems, alreadyPushed: true };
    return { ok: true, problems, alreadyPushed, basePlan: plan.plan };
  }
  if (problems.length === 0) {
    const remoteHead = await remoteBranchHead(ws, state.remote.name, state.branch, auth);
    if (remoteHead && remoteHead === branchHead) alreadyPushed = true;
    else if (remoteHead) problems.push(`the remote already has a different ${state.branch}; the factory never overwrites remote branches`);
  }
  return { ok: problems.length === 0, problems, alreadyPushed };
}

/**
 * Decide how the factory commits land on the remote base branch. Unchanged since the run started (or
 * absent): fast-forward to them. Moved: a merge commit on top of its new head, only when git merges
 * cleanly (that merged result was not re-tested). Conflicts: refused.
 */
async function planBasePush(ws: string, state: RunState, base: string, head: string, auth?: GitAuth): Promise<{ plan: BasePushPlan } | { alreadyPushed: true } | { problem: string }> {
  const remoteHead = await fetchRemoteBranch(ws, state.remote.name, base, auth);
  if (remoteHead && (remoteHead === head || (await isAncestor(ws, head, remoteHead)))) return { alreadyPushed: true };
  if (!remoteHead || remoteHead === state.baseSha || (await isAncestor(ws, remoteHead, head))) {
    return { plan: { branch: base, remoteHead, kind: "fast-forward", commit: head } };
  }
  const merged = await mergeCommits(ws, remoteHead, head, `Merge ${state.branch} into ${base}\n\nFactory-Run: ${state.runId}`, state.identity);
  if ("conflicts" in merged) {
    const files = [...new Set(merged.conflicts)];
    return { problem: `${base} on the remote has changed since the run started and conflicts with this change${files.length ? ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})` : ""}. Push the factory branch and open a pull request instead.` };
  }
  return { plan: { branch: base, remoteHead, kind: "merge", commit: merged.commit } };
}

function consume(state: RunState, token: string, now: Date) {
  const records = readApprovals(state);
  const r = records.find((x) => x.tokenHash === hash(token));
  if (r) r.consumedAt = now.toISOString();
  writeFileSync(approvalsFile(state), JSON.stringify(records, null, 2) + "\n");
}

/**
 * Guard → consume the approval → push exactly one branch (no force) → verify the remote → record.
 * "branch": the factory branch. "base": the run's base branch (fast-forward, or a clean merge when it moved).
 */
export async function pushRun(state: RunState, token: string, now = new Date(), auth?: GitAuth, target: PushTarget = "branch"): Promise<{ state: RunState; output: string }> {
  const home = homeOfRunDir(state.runDir);
  const targetBranch = pushTargetBranch(state, target) ?? state.branch;
  const guard = await prePushGuard(state, token, now, auth, target);
  if (!guard.ok) {
    audit(home, { action: "push.refused", runId: state.runId, detail: { target, branch: targetBranch, problems: guard.problems } });
    throw new Error(`Push refused:\n  - ${guard.problems.join("\n  - ")}`);
  }
  consume(state, token, now); // single use, even if the push itself fails
  if (guard.alreadyPushed) {
    const next: RunState = { ...state, status: "pushed", pushedAt: state.pushedAt ?? now.toISOString(), pushOutput: "remote already up to date", pushedTo: state.pushedTo ?? { target, branch: targetBranch, commit: state.commits?.at(-1) ?? "", merged: false } };
    saveRunState(next);
    return { state: next, output: "remote already up to date" };
  }
  if (auth) audit(home, { action: "credential.use", runId: state.runId, detail: { for: "push", ...("ssh" in auth ? { method: "ssh-key" } : { username: auth.username }) } });
  const plan = guard.basePlan;
  const expected = plan ? plan.commit : state.commits?.at(-1);
  const output = plan
    ? await pushCommitToBranch(state.workspaceDir, state.remote.name, plan.commit, plan.branch, auth)
    : await pushBranchUnguarded(state.workspaceDir, state.remote.name, state.branch, state.defaultBranch, auth);
  const remoteHead = await remoteBranchHead(state.workspaceDir, state.remote.name, targetBranch, auth);
  if (!expected || remoteHead !== expected) throw new Error(`Push reported success but the remote ${targetBranch} is ${remoteHead}`);
  const next: RunState = { ...state, status: "pushed", pushedAt: now.toISOString(), pushOutput: output, pushedTo: { target, branch: targetBranch, commit: expected, merged: plan?.kind === "merge" } };
  saveRunState(next);
  audit(home, { action: "push.done", runId: state.runId, detail: { target, branch: targetBranch, remote: state.remote.url, head: remoteHead, ...(plan ? { how: plan.kind } : {}) } });
  return { state: next, output };
}
