/**
 * CLI for the post-run lifecycle: inspect/edit the commit plan, approve (create commits), push.
 * Pushing always requires the user to type the branch name (or pass it with --confirm).
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { userInfo } from "node:os";
import type { FactoryConfig } from "@factory/config";
import { git } from "@factory/git";
import {
  approveCommits,
  archiveRun,
  deleteArchivedRun,
  findRunDir,
  isArchived,
  unarchiveRun,
  grantPushApproval,
  listRuns,
  loadCommitPlan,
  loadRunState,
  mergeIntoNext,
  pushRun,
  pushTargetBranch,
  type PushTarget,
  credentialFor,
  createPullRequest,
  githubTokenFor,
  parseGitHubRemote,
  saveCommitPlan,
} from "@factory/orchestrator";
import { renderCommitPlan, renderRunState } from "./render.ts";

export function cmdRuns(homeDir: string, archived = false): number {
  const runs = listRuns(homeDir, { archived });
  if (!runs.length) console.log(archived ? "The archive is empty." : "No resumable runs yet.");
  for (const r of runs) console.log(renderRunState(r));
  return 0;
}

/** factory archive <run> / factory unarchive <run> */
export function cmdArchive(homeDir: string, runRef: string | undefined, restore: boolean): number {
  if (!runRef) throw new Error(`usage: factory ${restore ? "unarchive" : "archive"} <run>`);
  const runDir = findRunDir(homeDir, runRef);
  if (restore) {
    if (!isArchived(runDir)) throw new Error("That run is not archived");
    unarchiveRun(runDir, `${userInfo().username} (cli)`);
    console.log(`Restored ${runDir.split(/[\\/]/).pop()} from the archive.`);
  } else {
    if (isArchived(runDir)) throw new Error("That run is already archived");
    archiveRun(runDir, `${userInfo().username} (cli)`);
    console.log(`Archived ${runDir.split(/[\\/]/).pop()}. Its data is kept; restore it with: factory unarchive <run>`);
  }
  return 0;
}

/** factory delete <run> [--yes] | factory delete --all-archived [--yes]: permanently remove archived runs. */
export async function cmdDelete(homeDir: string, runRef: string | undefined, opts: { allArchived?: boolean; yes?: boolean }): Promise<number> {
  let dirs: string[];
  if (opts.allArchived) {
    // Every archived run directory, including runs that ended before writing resumable state.
    const runsRoot = join(homeDir, "runs");
    dirs = existsSync(runsRoot) ? readdirSync(runsRoot).map((d) => join(runsRoot, d)).filter((d) => isArchived(d)) : [];
    if (!dirs.length) {
      console.log("The archive is empty.");
      return 0;
    }
  } else {
    if (!runRef) throw new Error("usage: factory delete <run> [--yes]   or   factory delete --all-archived [--yes]");
    const dir = findRunDir(homeDir, runRef);
    if (!isArchived(dir)) throw new Error("Only archived runs can be deleted; archive it first: factory archive <run>");
    dirs = [dir];
  }
  const names = dirs.map((d) => d.split(/[\\/]/).pop()!);
  if (!opts.yes) {
    console.log(`This permanently deletes ${names.length} archived run${names.length === 1 ? "" : "s"} (workspace, diff, logs, commit plan):\n  ${names.join("\n  ")}`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Type 'delete' to confirm: ")).trim();
    rl.close();
    if (answer !== "delete") {
      console.log("Nothing deleted.");
      return 1;
    }
  }
  const removals = dirs.map((d) => deleteArchivedRun(d, `${userInfo().username} (cli)`).removed);
  await Promise.all(removals);
  console.log(`Deleted ${names.length} run${names.length === 1 ? "" : "s"}.`);
  return 0;
}

/**
 *   factory commits <run>                               show the plan
 *   factory commits <run> set C1 --subject "..." [--body "..."]
 *   factory commits <run> merge C1                      merge C1 into the next commit
 */
export function cmdCommits(homeDir: string, args: string[], opts: { subject?: string; body?: string }): number {
  const [runRef, action, target] = args;
  if (!runRef) throw new Error("usage: factory commits <run> [set <C#> --subject ... [--body ...] | merge <C#>]");
  const state = loadRunState(findRunDir(homeDir, runRef));
  let plan = loadCommitPlan(state);
  if (action) {
    if (state.status !== "awaiting_approval") throw new Error(`Run is ${state.status}; the commit plan can only be edited before approval`);
    if (action === "set") {
      const c = plan.commits.find((x) => x.id === target);
      if (!c) throw new Error(`No commit ${target}`);
      if (opts.subject === undefined && opts.body === undefined) throw new Error("set needs --subject and/or --body");
      if (opts.subject !== undefined) c.subject = opts.subject.trim();
      if (opts.body !== undefined) c.body = opts.body.replace(/\\n/g, "\n").trim();
      c.editedByUser = true;
    } else if (action === "merge") {
      if (!target) throw new Error("merge needs a commit id, e.g. merge C1");
      plan = mergeIntoNext(plan, target);
    } else {
      throw new Error(`Unknown action "${action}" (use set or merge)`);
    }
    saveCommitPlan(state, plan);
  }
  console.log(renderCommitPlan(plan));
  console.log(`\nPlan file: ${state.runDir}/commit_plan.json (subjects and bodies may also be edited there).`);
  return 0;
}

export async function cmdApprove(homeDir: string, runRef: string | undefined): Promise<number> {
  if (!runRef) throw new Error("usage: factory approve <run>");
  const state = loadRunState(findRunDir(homeDir, runRef));
  const { state: next, shas } = await approveCommits(state, `${userInfo().username} (cli)`);
  const log = (await git(next.workspaceDir, ["log", "--oneline", "--no-decorate", `${next.baseSha}..${next.branch}`])).stdout.trim();
  console.log(`✅ Created ${shas.length} commit(s) on ${next.branch}; final tree verified against the reviewed tree.\n`);
  console.log(log.split("\n").map((l) => `   ${l}`).join("\n"));
  console.log(`\nNext:  factory push ${next.runId}`);
  return 0;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function cmdPush(homeDir: string, runRef: string | undefined, confirm: string | undefined, config?: Pick<FactoryConfig, "homeDir" | "secretKey" | "git">, pr?: { draft?: boolean }, target: PushTarget = "branch"): Promise<number> {
  if (!runRef) throw new Error("usage: factory push <run> [--to-base] [--confirm <branch>]");
  const state = loadRunState(findRunDir(homeDir, runRef));
  if (state.status === "awaiting_approval") throw new Error(`Approve the commits first: factory approve ${state.runId}`);
  if (target === "base" && pr) throw new Error("--pr opens a pull request for the factory branch; it cannot be combined with --to-base");
  const targetBranch = pushTargetBranch(state, target);
  if (!targetBranch) throw new Error("This run has no base branch to merge into.");

  const log = (await git(state.workspaceDir, ["log", "--oneline", "--no-decorate", `${state.baseSha}..${state.branch}`])).stdout.trim();
  const what = target === "base"
    ? `About to merge ${state.branch} into ${targetBranch} and push ${targetBranch}:\n   (fast-forward when ${targetBranch} has not moved since the run started; otherwise a merge commit, only if it merges cleanly)\n`
    : `About to push:\n   branch:  ${state.branch}\n`;
  console.log(`${what}   remote:  ${state.remote.name} (${state.remote.url})\n   commits:\n${log.split("\n").map((l) => `     ${l}`).join("\n")}\n`);

  let typed = confirm;
  if (typed === undefined) {
    if (!process.stdin.isTTY) throw new Error(`Refusing to push without confirmation. Re-run with --confirm ${targetBranch}`);
    typed = await ask(`Type ${target === "base" ? `"${targetBranch}"` : "the branch name"} to confirm the push: `);
  }
  if (typed !== targetBranch) {
    console.log("Push cancelled (branch name did not match).");
    return 3;
  }
  // The human confirmation becomes a single-use approval token that the deterministic guard verifies.
  const token = grantPushApproval(state, `${userInfo().username} (cli)`, new Date(), target);
  const auth = config ? credentialFor(config, state.remote.url) : undefined;
  if (auth) console.log("ssh" in auth ? "Using the SSH key from FACTORY_GIT_SSH_KEY for this remote." : `Using the configured token for this remote (user ${auth.username}).`);
  const { state: pushed, output } = await pushRun(state, token, new Date(), auth, target);
  if (target === "base") console.log(`🚀 ${pushed.pushedTo?.merged ? `Merged (merge commit; ${targetBranch} had moved)` : "Fast-forwarded"} ${targetBranch} and pushed it to ${state.remote.name}.`);
  else console.log(`🚀 Pushed ${state.branch} to ${state.remote.name}.`);
  if (output) console.log(output.split("\n").map((l) => `   ${l}`).join("\n"));
  if (target === "base") return 0;
  if (pr && config) return cmdPullRequest(config, state.runId, pr);
  if (config && parseGitHubRemote(state.remote.url) && state.defaultBranch) console.log(`\nNext:  factory pr ${state.runId}   (open a pull request)`);
  return 0;
}

/** Open a pull request for a pushed run (idempotent). */
export async function cmdPullRequest(config: Pick<FactoryConfig, "homeDir" | "secretKey">, runRef: string | undefined, opts: { draft?: boolean } = {}): Promise<number> {
  if (!runRef) throw new Error("usage: factory pr <run> [--draft]");
  const state = loadRunState(findRunDir(config.homeDir, runRef));
  const token = githubTokenFor(config, state.remote.url);
  const { pr, created } = await createPullRequest(state, { ...(token ? { token } : {}), ...(opts.draft ? { draft: true } : {}), actor: `${userInfo().username} (cli)` });
  console.log(`${created ? "🔀 Opened" : "Already open:"} pull request #${pr.number}${pr.draft ? " (draft)" : ""}: ${pr.url}`);
  return 0;
}
