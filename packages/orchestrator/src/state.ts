/**
 * Persistent run state (BLUEPRINT §12), so approval and push can happen in a later process than the run.
 * Stored as runs/<runId>/state.json; every transition rewrites it atomically.
 */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskBrief, Tier } from "@factory/core";
import type { CommitIdentity } from "@factory/git";
import type { RunStatus } from "./types.ts";

export interface UnitSnapshotRef {
  unitId: string;
  title: string;
  intent: string;
  /** Commit sha of the unit's snapshot. */
  snapshot: string;
}

export interface RunState {
  version: 1;
  runId: string;
  status: RunStatus;
  source: string;
  runDir: string;
  workspaceDir: string;
  branch: string;
  baseSha: string;
  defaultBranch: string | null;
  /** The branch the run started from; pull requests target it. Absent in older runs: the default branch. */
  baseBranch?: string | null;
  remote: { name: string; url: string | null };
  identity: CommitIdentity;
  brief: TaskBrief;
  tier: Tier;
  units: UnitSnapshotRef[];
  /** Snapshot of the reviewed, validated working tree, and its tree id (the commit invariant). */
  finalSnapshot: string;
  finalTreeSha: string;
  /** Why the run needs a human decision before commits can be approved. */
  escalation?: { kind: "review"; reason: string; acceptedBy?: string; acceptedAt?: string };
  /** Hygiene found something that must block a push (secret / conflict marker). */
  hygieneBlocking: boolean;
  /** Commits created on approval (oldest first). */
  commits?: string[];
  approvedAt?: string;
  pushedAt?: string;
  pushOutput?: string;
  /** Where the push went: the factory branch, or the base branch (merged: through a merge commit, because the base had moved). */
  pushedTo?: { target: "branch" | "base"; branch: string; commit: string; merged: boolean };
  /** Pull request opened for the pushed branch. */
  pullRequest?: import("./pullrequest.ts").PullRequestInfo;
  updatedAt: string;
}

export const stateFile = (runDir: string) => join(runDir, "state.json");

export function saveRunState(state: RunState): void {
  const file = stateFile(state.runDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2) + "\n");
  renameSync(tmp, file);
}

export function loadRunState(runDir: string): RunState {
  const file = stateFile(runDir);
  if (!existsSync(file)) throw new Error(`No resumable state for this run (${file} not found). Only runs that reached commit preparation can be approved or pushed.`);
  return JSON.parse(readFileSync(file, "utf8")) as RunState;
}

/** Resolve a run directory from a run id or a unique prefix of one. */
export function findRunDir(homeDir: string, runIdOrPrefix: string): string {
  const runs = join(homeDir, "runs");
  if (!existsSync(runs)) throw new Error(`No runs found in ${runs}`);
  const matches = readdirSync(runs).filter((d) => d === runIdOrPrefix || d.startsWith(runIdOrPrefix) || d.endsWith(runIdOrPrefix));
  if (matches.length === 0) throw new Error(`No run matches "${runIdOrPrefix}"`);
  if (matches.length > 1 && !matches.includes(runIdOrPrefix)) throw new Error(`"${runIdOrPrefix}" matches several runs: ${matches.join(", ")}`);
  return join(runs, matches.includes(runIdOrPrefix) ? runIdOrPrefix : matches[0]!);
}

/** Runs with resumable state. Archived runs are listed only when `archived` is true (and then only those). */
export function listRuns(homeDir: string, opts: { archived?: boolean } = {}): RunState[] {
  const runs = join(homeDir, "runs");
  if (!existsSync(runs)) return [];
  return readdirSync(runs)
    .filter((d) => existsSync(stateFile(join(runs, d))))
    .filter((d) => existsSync(join(runs, d, "archived.json")) === !!opts.archived)
    .map((d) => loadRunState(join(runs, d)))
    .sort((a, b) => b.runId.localeCompare(a.runId));
}
