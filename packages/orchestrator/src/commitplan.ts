/**
 * Commit decomposition (BLUEPRINT §11.3).
 *
 * Groups: one per completed unit, in plan order. Review corrections to a file are folded into the last
 * group that touched it; corrections to files no unit touched form a final "review" group. A single-unit tier, or a
 * single group, yields one commit. Tiny groups (< 5 changed lines) merge into the next one.
 *
 * Users may edit subjects/bodies and merge ADJACENT commits. Reordering is not offered: later units may
 * depend on earlier ones, and moving them would create intermediate commits that never existed or built.
 */
import { readFileSync } from "node:fs";
import { isSingleUnitTier, normalizeTier } from "@factory/core";
import { changedBetween, git } from "@factory/git";
import type { RunState } from "./state.ts";

export const REVIEW_GROUP = "REVIEW";

export interface PlannedCommit {
  id: string;
  /** Units (or "REVIEW") whose changes this commit contains, in order. Not editable directly. */
  unitIds: string[];
  /** Informational; recomputed from unitIds on approval. */
  files: string[];
  insertions: number;
  deletions: number;
  subject: string;
  body: string;
  editedByUser: boolean;
}

export interface CommitPlan {
  version: 1;
  runId: string;
  branch: string;
  baseSha: string;
  finalSnapshot: string;
  finalTreeSha: string;
  commits: PlannedCommit[];
}

export interface Group {
  unitIds: string[];
  files: string[];
  /** Snapshot holding this group's end state (last unit's snapshot; final snapshot for REVIEW). */
  snapshot: string;
  insertions: number;
  deletions: number;
}

async function numstat(ws: string, a: string, b: string, paths: string[]): Promise<{ ins: number; del: number }> {
  if (!paths.length) return { ins: 0, del: 0 };
  const r = await git(ws, ["diff", "--numstat", a, b, "--", ...paths]);
  let ins = 0;
  let del = 0;
  for (const line of r.stdout.split("\n").filter(Boolean)) {
    const [i, d] = line.split("\t");
    ins += Number(i) || 0; // binary files report "-"
    del += Number(d) || 0;
  }
  return { ins, del };
}

/** Derive groups (files + end snapshot + size) from an ordered list of unit-id groupings. */
export async function deriveGroups(state: RunState, groupings: string[][]): Promise<Group[]> {
  const ws = state.workspaceDir;
  const snapOf = new Map(state.units.map((u) => [u.unitId, u.snapshot]));
  // Files each unit changed (relative to the previous unit's snapshot).
  const unitFiles = new Map<string, string[]>();
  let prev = state.baseSha;
  for (const u of state.units) {
    unitFiles.set(u.unitId, (await changedBetween(ws, prev, u.snapshot)).map((f) => f.path));
    prev = u.snapshot;
  }
  const lastUnitSnap = prev;
  const corrections = (await changedBetween(ws, lastUnitSnap, state.finalSnapshot)).map((f) => f.path);

  const groups: Group[] = groupings.map((ids) => {
    const files = new Set<string>();
    for (const id of ids) for (const f of id === REVIEW_GROUP ? [] : unitFiles.get(id) ?? []) files.add(f);
    const lastId = [...ids].reverse().find((id) => id !== REVIEW_GROUP);
    const snapshot = ids.includes(REVIEW_GROUP) ? state.finalSnapshot : snapOf.get(lastId!) ?? state.finalSnapshot;
    return { unitIds: ids, files: [...files], snapshot, insertions: 0, deletions: 0 };
  });
  // Fold each correction into the last group that touched the file; the rest belong to the REVIEW group.
  const reviewGroup = groups.find((g) => g.unitIds.includes(REVIEW_GROUP));
  for (const f of corrections) {
    const owner = [...groups].reverse().find((g) => g.files.includes(f) && !g.unitIds.includes(REVIEW_GROUP));
    if (owner) continue; // its final content is taken from the final snapshot (see composeTreeChanges)
    if (reviewGroup && !reviewGroup.files.includes(f)) reviewGroup.files.push(f);
  }
  let prevSnap = state.baseSha;
  for (const g of groups) {
    const end = g === groups.at(-1) ? state.finalSnapshot : g.snapshot;
    const s = await numstat(ws, prevSnap, end, g.files);
    g.insertions = s.ins;
    g.deletions = s.del;
    prevSnap = end;
  }
  return groups;
}

/** Default grouping for a finished run. */
export async function defaultGroupings(state: RunState): Promise<string[][]> {
  const ws = state.workspaceDir;
  const unitIds = state.units.map((u) => u.unitId);
  // A new project's scaffold (U0) is always its own first commit; the task's work is grouped after it.
  if (unitIds[0] === "U0" && unitIds.length > 1) {
    const rest = await defaultGroupings({ ...state, units: state.units.slice(1), baseSha: state.units[0]!.snapshot });
    return [["U0"], ...rest];
  }
  // Milestones (architectural tier): one commit per milestone, its review corrections included.
  if (unitIds.some((id) => /^M\d+-/.test(id))) {
    const byMilestone = new Map<string, string[]>();
    for (const id of unitIds) {
      const m = /^(M\d+)-/.exec(id)?.[1] ?? id;
      byMilestone.set(m, [...(byMilestone.get(m) ?? []), id]);
    }
    const groups = [...byMilestone.values()];
    if (await hasOrphanCorrections(state)) groups.at(-1)!.push(REVIEW_GROUP);
    return groups;
  }
  if (isSingleUnitTier(normalizeTier(state.tier) ?? "routine") || unitIds.length <= 1) {
    return [[...unitIds, ...(await hasOrphanCorrections(state)) ? [REVIEW_GROUP] : []]];
  }
  let groupings: string[][] = unitIds.map((id) => [id]);
  if (await hasOrphanCorrections(state)) groupings.push([REVIEW_GROUP]);
  // Merge tiny groups (< 5 changed lines) into the next one.
  const groups = await deriveGroups(state, groupings);
  const merged: string[][] = [];
  let carry: string[] = [];
  groups.forEach((g, i) => {
    const ids = [...carry, ...g.unitIds];
    if (g.insertions + g.deletions < 5 && i < groups.length - 1) carry = ids;
    else {
      merged.push(ids);
      carry = [];
    }
  });
  void ws;
  return merged;
}

async function hasOrphanCorrections(state: RunState): Promise<boolean> {
  const ws = state.workspaceDir;
  const lastUnit = state.units.at(-1)?.snapshot ?? state.baseSha;
  const corrections = (await changedBetween(ws, lastUnit, state.finalSnapshot)).map((f) => f.path);
  if (!corrections.length) return false;
  const touched = new Set<string>();
  let prev = state.baseSha;
  for (const u of state.units) {
    for (const f of await changedBetween(ws, prev, u.snapshot)) touched.add(f.path);
    prev = u.snapshot;
  }
  return corrections.some((f) => !touched.has(f));
}

/**
 * Validate a (possibly user-edited) plan against the run. Structural edits other than merging adjacent
 * commits are rejected; messages must be usable.
 */
export function validateCommitPlan(plan: CommitPlan, state: RunState, hasReviewGroup: boolean): string[] {
  const problems: string[] = [];
  if (plan.runId !== state.runId) problems.push(`plan is for run ${plan.runId}, not ${state.runId}`);
  if (plan.finalTreeSha !== state.finalTreeSha) problems.push("finalTreeSha was modified; it must equal the reviewed tree");
  const flat = plan.commits.flatMap((c) => c.unitIds);
  const expected = [...state.units.map((u) => u.unitId), ...(hasReviewGroup ? [REVIEW_GROUP] : [])];
  if (flat.join(",") !== expected.join(",")) {
    problems.push(`commits must contain every unit exactly once and in order (${expected.join(", ")}); got ${flat.join(", ")}. Only merging adjacent commits is supported.`);
  }
  const ids = plan.commits.map((c) => c.id);
  if (new Set(ids).size !== ids.length) problems.push("commit ids must be unique");
  for (const c of plan.commits) {
    if (!c.subject?.trim()) problems.push(`${c.id}: subject is empty`);
    else if (c.subject.length > 100) problems.push(`${c.id}: subject is longer than 100 characters`);
    if (/\n/.test(c.subject)) problems.push(`${c.id}: subject must be a single line`);
  }
  return problems;
}

export function readCommitPlan(path: string): CommitPlan {
  return JSON.parse(readFileSync(path, "utf8")) as CommitPlan;
}

/** Merge commit `id` into the following commit (adjacent merge). Messages: the later commit's, unless edited. */
export function mergeIntoNext(plan: CommitPlan, id: string): CommitPlan {
  const i = plan.commits.findIndex((c) => c.id === id);
  if (i < 0) throw new Error(`No commit ${id}`);
  if (i === plan.commits.length - 1) throw new Error(`${id} is the last commit; merge the previous one into it instead`);
  const a = plan.commits[i]!;
  const b = plan.commits[i + 1]!;
  const merged: PlannedCommit = {
    ...b,
    unitIds: [...a.unitIds, ...b.unitIds],
    files: [...new Set([...a.files, ...b.files])],
    insertions: a.insertions + b.insertions,
    deletions: a.deletions + b.deletions,
    body: [b.body, a.body].filter(Boolean).join("\n\n"),
  };
  const commits = [...plan.commits.slice(0, i), merged, ...plan.commits.slice(i + 2)].map((c, k) => ({ ...c, id: `C${k + 1}` }));
  return { ...plan, commits };
}
