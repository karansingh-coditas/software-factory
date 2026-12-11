/**
 * Planner agent (BLUEPRINT §8.1): splits a moderate-or-larger task into ordered work units. The plan is validated
 * deterministically; the agent must fix any structural problem before it is accepted.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Plan, type TaskBrief, type Tier, type WorkUnit } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";

export const MAX_UNITS: Record<Tier, number> = { trivial: 1, routine: 1, moderate: 5, complex: 10, architectural: 15 };

export const PLANNER_SYSTEM_PROMPT = `You are the Planner agent of an autonomous software factory. You do not change code.

Your job: split a task into a short sequence of work units that a careful junior engineer can implement one at a time.

Rules for units:
- Each unit is one coherent change that leaves the code working and its tests passing (e.g. "add cancelOrder to the order service", then "expose POST /orders/:id/cancel").
- Order units so each builds on earlier ones; list those in dependsOn.
- targetFiles must be existing files (check with find/ls). newFiles are files the unit creates.
- Put the tests for a behaviour in the same unit as the behaviour.
- Give each unit 1-4 acceptance criteria that can be checked by a test.
- Use as FEW units as possible. Do not create units for reviewing, documenting or "verifying".
- Map every requirement (R1, R2, ...) to at least one unit via requirementIds.

Read the relevant files before planning. When done, call submit_result with the plan. Do not reply with plain text.`;

/** Structural checks the plan must pass. Returned strings are shown to the Planner to fix. */
export function validatePlan(plan: Plan, brief: TaskBrief, ws: string, maxUnits: number): string[] {
  const problems: string[] = [];
  if (plan.units.length > maxUnits) problems.push(`Use at most ${maxUnits} units (you have ${plan.units.length}); merge small ones.`);
  const ids = plan.units.map((u) => u.id);
  if (new Set(ids).size !== ids.length) problems.push("Unit ids must be unique.");
  const seen = new Set<string>();
  for (const u of plan.units) {
    for (const d of u.dependsOn) if (!seen.has(d)) problems.push(`${u.id} depends on ${d}, which is not an earlier unit.`);
    for (const f of u.targetFiles) {
      if (!existsSync(join(ws, f)) && !plan.units.some((x) => x.newFiles.includes(f))) {
        problems.push(`${u.id}: targetFile "${f}" does not exist. Use an existing path relative to the repository root, or list it in newFiles.`);
      }
    }
    for (const f of u.newFiles) if (existsSync(join(ws, f))) problems.push(`${u.id}: newFile "${f}" already exists; list it in targetFiles instead.`);
    if (u.targetFiles.length === 0 && u.newFiles.length === 0) problems.push(`${u.id} names no files to change.`);
    seen.add(u.id);
  }
  const reqIds = new Set(brief.requirements.map((r) => r.id));
  const covered = new Set(plan.units.flatMap((u) => u.requirementIds));
  const missing = [...reqIds].filter((r) => !covered.has(r));
  if (missing.length) problems.push(`Requirements not assigned to any unit: ${missing.join(", ")}.`);
  const unknown = [...covered].filter((r) => !reqIds.has(r));
  if (unknown.length) problems.push(`Unknown requirement ids: ${unknown.join(", ")} (valid: ${[...reqIds].join(", ")}).`);
  return problems;
}

export function plannerSpec(ws: string, brief: TaskBrief, tier: Tier): AgentSpec<typeof Plan> {
  return {
    role: "planner",
    systemPrompt: PLANNER_SYSTEM_PROMPT,
    tools: ["read", "grep", "find", "ls"],
    outputSchema: Plan,
    submitDescription: `Submit the plan (at most ${MAX_UNITS[tier]} units).`,
    maxToolCalls: 16,
    validate: (plan) => validatePlan(plan, brief, ws, MAX_UNITS[tier]),
  };
}

export function renderPlanPrompt(args: { task: string; brief: TaskBrief; tier: Tier; context: string; explorerNotes?: string }): string {
  const reqs = args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  return `## Task
${args.task.trim()}

## Brief (tier ${args.tier})
${args.brief.summary}
${reqs}
${args.explorerNotes ? `\n## Where the change belongs (from exploration)\n${args.explorerNotes}\n` : ""}
${args.context}

Plan the work units now (at most ${MAX_UNITS[args.tier]}).`;
}

/** Trivial and routine tiers: the brief becomes a single unit without an LLM call. */
export function singleUnitPlan(brief: TaskBrief, targetFiles: string[]): Plan {
  const unit: WorkUnit = {
    id: "U1",
    title: brief.summary.slice(0, 60),
    intent: brief.summary,
    targetFiles,
    newFiles: [],
    dependsOn: [],
    requirementIds: brief.requirements.map((r) => r.id),
    acceptanceCriteria: brief.requirements.map((r, i) => ({ id: `AC${i + 1}`, text: r.text, check: "test" as const })),
  };
  return { approach: brief.summary, units: [unit], risks: [] };
}

export function renderUnitPrompt(args: {
  task: string;
  brief: TaskBrief;
  plan: Plan;
  unit: WorkUnit;
  done: { unit: WorkUnit; summary: string }[];
  context: string;
  checkKinds: string[];
  /** Where the Explorer agent says the change belongs. */
  explorerNotes?: string;
}): string {
  const u = args.unit;
  const criteria = u.acceptanceCriteria.map((c) => `- ${c.id}: ${c.text}`).join("\n");
  const doneText = args.done.length ? args.done.map((d) => `- ${d.unit.id} ${d.unit.title}: ${d.summary}`).join("\n") : "- (this is the first unit)";
  const later = args.plan.units.filter((x) => x !== u && !args.done.some((d) => d.unit === x));
  return `## Overall task
${args.task.trim()}

Plan approach: ${args.plan.approach}

## Already done (do not redo)
${doneText}

## YOUR UNIT: ${u.id} — ${u.title}
${u.intent}

Files to change: ${u.targetFiles.join(", ") || "(none)"}
Files to create: ${u.newFiles.join(", ") || "(none)"}

Acceptance criteria:
${criteria}
${later.length ? `\nLater units (NOT your job now): ${later.map((x) => `${x.id} ${x.title}`).join("; ")}\n` : ""}
Checks you can run with run_check: ${args.checkKinds.join(", ") || "none"}
${args.explorerNotes ? `
## Where to make the change (from exploration)
${args.explorerNotes}
` : ""}
${args.context}

Implement ONLY unit ${u.id} now, with tests for its acceptance criteria. Then submit with unitId "${u.id}".`;
}
