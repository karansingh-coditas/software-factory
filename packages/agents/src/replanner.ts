/**
 * Replanner agent: folds mid-run change requests into the work that is left. It sees what is already
 * done and what was still planned, and returns the units that remain, which may keep, rework, drop or
 * add units, including units that change or undo finished work.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { WorkUnit, type TaskBrief } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";

export const Replan = Type.Object({
  approach: Type.String({ description: "The overall approach after the change, in 2-4 sentences" }),
  units: Type.Array(WorkUnit, { description: "The work that remains, in order. Empty if the finished work already satisfies everything." }),
  notes: Type.String({ description: "What changed in the plan and why, in 1-3 sentences" }),
});
export type Replan = Static<typeof Replan>;

export const REPLANNER_SYSTEM_PROMPT = `You are the Replanner agent of an autonomous software factory. You do not change code.

While the factory was implementing a task, the user sent change requests. Your job: decide what work remains so that the final result satisfies the task AS CHANGED.

Rules:
- Changes take precedence over the original task and plan where they conflict; later changes over earlier ones.
- Units already done are committed to the working tree. Do not redo them. If a change makes finished work wrong or unwanted, add a unit that adjusts or removes it.
- Keep planned units that still make sense (you may edit them), drop ones the change makes unnecessary, add new ones the change requires.
- Each unit is one coherent change that leaves the code working with its tests passing. Put tests for a behaviour in the same unit.
- targetFiles must exist now (check with find/ls); newFiles must not exist yet.
- Use new unit ids that are not already taken (the prompt lists the taken ones). dependsOn may name done units or earlier units in your list.
- Use as FEW units as possible. Return an empty list only if the finished work already satisfies the task as changed.
- requirementIds must be ids from the brief.

Read the relevant files before deciding. When done, call submit_result. Do not reply with plain text.`;

export function validateReplan(r: Replan, brief: TaskBrief, ws: string, takenIds: readonly string[], maxUnits: number): string[] {
  const problems: string[] = [];
  if (r.units.length > maxUnits) problems.push(`Use at most ${maxUnits} units (you have ${r.units.length}); merge small ones.`);
  const ids = r.units.map((u) => u.id);
  if (new Set(ids).size !== ids.length) problems.push("Unit ids must be unique.");
  const taken = new Set(takenIds);
  const seen = new Set<string>(takenIds);
  const reqIds = new Set(brief.requirements.map((x) => x.id));
  for (const u of r.units) {
    if (taken.has(u.id)) problems.push(`${u.id} is already taken by a finished unit; use a new id.`);
    for (const d of u.dependsOn) if (!seen.has(d)) problems.push(`${u.id} depends on ${d}, which is neither done nor an earlier unit in your list.`);
    for (const f of u.targetFiles) {
      if (!existsSync(join(ws, f)) && !r.units.some((x) => x.newFiles.includes(f))) problems.push(`${u.id}: targetFile "${f}" does not exist. Use an existing path, or list it in newFiles.`);
    }
    for (const f of u.newFiles) if (existsSync(join(ws, f))) problems.push(`${u.id}: newFile "${f}" already exists; list it in targetFiles instead.`);
    if (u.targetFiles.length === 0 && u.newFiles.length === 0) problems.push(`${u.id} names no files to change.`);
    const unknown = u.requirementIds.filter((x) => !reqIds.has(x));
    if (unknown.length) problems.push(`${u.id}: unknown requirement ids ${unknown.join(", ")} (valid: ${[...reqIds].join(", ")}).`);
    seen.add(u.id);
  }
  return problems;
}

export function replannerSpec(ws: string, brief: TaskBrief, takenIds: readonly string[], maxUnits: number): AgentSpec<typeof Replan> {
  return {
    role: "replanner",
    systemPrompt: REPLANNER_SYSTEM_PROMPT,
    tools: ["read", "grep", "find", "ls"],
    outputSchema: Replan,
    submitDescription: `Submit the remaining work (at most ${maxUnits} units; empty if nothing is left to do).`,
    maxToolCalls: 16,
    validate: (r) => validateReplan(r, brief, ws, takenIds, maxUnits),
  };
}

export function renderReplanPrompt(args: {
  task: string;
  brief: TaskBrief;
  approach: string;
  done: { unit: WorkUnit; summary: string; files: string[] }[];
  remaining: WorkUnit[];
  takenIds: readonly string[];
  context: string;
}): string {
  const reqs = args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  const done = args.done.length
    ? args.done.map((d) => `- ${d.unit.id} ${d.unit.title}: ${d.summary}${d.files.length ? ` (files: ${d.files.join(", ")})` : ""}`).join("\n")
    : "- (nothing yet)";
  const remaining = args.remaining.length
    ? args.remaining.map((u) => `- ${u.id} ${u.title}: ${u.intent} [files: ${[...u.targetFiles, ...u.newFiles].join(", ")}; requirements: ${u.requirementIds.join(", ")}]`).join("\n")
    : "- (none: every planned unit is done)";
  return `## Task (as originally written)
${args.task.trim()}

## Brief (updated for the changes)
${args.brief.summary}
${reqs}

## Plan approach so far
${args.approach}

## Done (already in the working tree)
${done}

## Still planned
${remaining}

Ids already taken: ${args.takenIds.join(", ") || "none"}
${args.context}

Decide the remaining work now.`;
}
