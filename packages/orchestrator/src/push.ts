/**
 * Guarded push (BLUEPRINT §11.5). Pushing always needs an explicit, single-use, short-lived approval
 * token issued to a human, and a deterministic pre-push guard that no prompt or agent can talk past.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  commitsBetween,
  FACTORY_BRANCH_PREFIX,
  git,
  isProtectedBranch,
  pushBranchUnguarded,
  remoteBranchHead,
  remoteUrl,
  treeOf,
  type GitAuth,
} from "@factory/git";
import { saveRunState, type RunState } from "./state.ts";
import { audit, homeOfRunDir } from "./audit.ts";

export const APPROVAL_TTL_MS = 15 * 60_000;

interface ApprovalRecord {
  kind: "push";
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

/** Record a human's push approval. Returns the token (shown once; only its hash is stored). */
export function grantPushApproval(state: RunState, grantedBy: string, now = new Date()): string {
  const token = randomBytes(24).toString("hex");
  const records = readApprovals(state);
  records.push({ kind: "push", tokenHash: hash(token), grantedBy, grantedAt: now.toISOString(), expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString() });
  writeFileSync(approvalsFile(state), JSON.stringify(records, null, 2) + "\n");
  audit(homeOfRunDir(state.runDir), { actor: grantedBy, action: "push.approve", runId: state.runId, detail: { branch: state.branch, remote: state.remote.url } });
  return token;
}

export interface GuardResult {
  ok: boolean;
  problems: string[];
  /** Remote already has exactly this head: nothing to push. */
  alreadyPushed: boolean;
}

/** Every check must pass. Pure verification; consumes nothing. */
export async function prePushGuard(state: RunState, token: string, now = new Date(), auth?: GitAuth): Promise<GuardResult> {
  const problems: string[] = [];
  const ws = state.workspaceDir;

  const record = readApprovals(state).find((r) => r.kind === "push" && r.tokenHash === hash(token));
  if (!record) problems.push("no push approval matches this token");
  else if (record.consumedAt) problems.push("this push approval was already used");
  else if (Date.parse(record.expiresAt) < now.getTime()) problems.push("this push approval has expired; approve again");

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
  if (problems.length === 0) {
    const remoteHead = await remoteBranchHead(ws, state.remote.name, state.branch, auth);
    if (remoteHead && remoteHead === branchHead) alreadyPushed = true;
    else if (remoteHead) problems.push(`the remote already has a different ${state.branch}; the factory never overwrites remote branches`);
  }
  return { ok: problems.length === 0, problems, alreadyPushed };
}

function consume(state: RunState, token: string, now: Date) {
  const records = readApprovals(state);
  const r = records.find((x) => x.tokenHash === hash(token));
  if (r) r.consumedAt = now.toISOString();
  writeFileSync(approvalsFile(state), JSON.stringify(records, null, 2) + "\n");
}

/** Guard → consume the approval → push exactly one branch (no force) → verify the remote → record. */
export async function pushRun(state: RunState, token: string, now = new Date(), auth?: GitAuth): Promise<{ state: RunState; output: string }> {
  const home = homeOfRunDir(state.runDir);
  const guard = await prePushGuard(state, token, now, auth);
  if (!guard.ok) {
    audit(home, { action: "push.refused", runId: state.runId, detail: { branch: state.branch, problems: guard.problems } });
    throw new Error(`Push refused:\n  - ${guard.problems.join("\n  - ")}`);
  }
  consume(state, token, now); // single use, even if the push itself fails
  if (guard.alreadyPushed) {
    const next: RunState = { ...state, status: "pushed", pushedAt: state.pushedAt ?? now.toISOString(), pushOutput: "remote already up to date" };
    saveRunState(next);
    return { state: next, output: "remote already up to date" };
  }
  if (auth) audit(home, { action: "credential.use", runId: state.runId, detail: { for: "push", ...("ssh" in auth ? { method: "ssh-key" } : { username: auth.username }) } });
  const output = await pushBranchUnguarded(state.workspaceDir, state.remote.name, state.branch, state.defaultBranch, auth);
  const remoteHead = await remoteBranchHead(state.workspaceDir, state.remote.name, state.branch, auth);
  if (remoteHead !== state.commits?.at(-1)) throw new Error(`Push reported success but the remote ${state.branch} is ${remoteHead}`);
  const next: RunState = { ...state, status: "pushed", pushedAt: now.toISOString(), pushOutput: output };
  saveRunState(next);
  audit(home, { action: "push.done", runId: state.runId, detail: { branch: state.branch, remote: state.remote.url, head: remoteHead } });
  return { state: next, output };
}
