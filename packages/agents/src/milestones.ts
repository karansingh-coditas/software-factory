/**
 * Milestone planning for the architectural tier (BLUEPRINT §8.2): an architectural change is split into 2-6 milestones,
 * each later planned and reviewed like a complex task. The milestone plan needs human approval before
 * any code changes.
 */
import { Type, type Static } from "typebox";
import type { TaskBrief } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";

export const MilestonePlan = Type.Object({
  approach: Type.String({ description: "The overall approach in 2-4 sentences" }),
  milestones: Type.Array(
    Type.Object({
      id: Type.String({ description: "M1, M2, ..." }),
      title: Type.String({ description: "Short title" }),
      goal: Type.String({ description: "What is true when this milestone is done; the code works and tests pass at that point" }),
      requirementIds: Type.Array(Type.String(), { description: "Requirements (R1, ...) this milestone delivers" }),
      exitCriteria: Type.Array(Type.String(), { description: "1-4 checkable statements" }),
    }),
    { minItems: 2, maxItems: 6 },
  ),
  risks: Type.Array(Type.String()),
});
export type MilestonePlan = Static<typeof MilestonePlan>;

export function validateMilestones(plan: MilestonePlan, brief: TaskBrief): string[] {
  const problems: string[] = [];
  const ids = plan.milestones.map((m) => m.id);
  if (ids.some((id, i) => id !== `M${i + 1}`)) problems.push(`Number the milestones M1, M2, ... in order (got ${ids.join(", ")}).`);
  const req = new Set(brief.requirements.map((r) => r.id));
  const covered = new Set(plan.milestones.flatMap((m) => m.requirementIds));
  const missing = [...req].filter((r) => !covered.has(r));
  if (missing.length) problems.push(`Requirements not delivered by any milestone: ${missing.join(", ")}.`);
  const unknown = [...covered].filter((r) => !req.has(r));
  if (unknown.length) problems.push(`Unknown requirement ids: ${unknown.join(", ")}.`);
  for (const m of plan.milestones) if (!m.exitCriteria.length) problems.push(`${m.id} needs at least one exit criterion.`);
  return problems;
}

export function milestonePlannerSpec(brief: TaskBrief): AgentSpec<typeof MilestonePlan> {
  return {
    role: "planner",
    systemPrompt: `You are the Planner agent of an autonomous software factory, planning a LARGE change (tier: architectural). You do not change code.

Split the task into 2-6 milestones. Each milestone:
- leaves the software working with all tests passing (no half-done states between milestones);
- delivers a visible, testable step (e.g. "data model and storage", then "API endpoints", then "UI");
- is small enough to be planned as up to 10 work units.
Order milestones so later ones build on earlier ones. Map every requirement (R1, ...) to a milestone.
A human approves this plan before any code is written, so state the approach and risks plainly.

Read the relevant files first. Call submit_result with the milestone plan; do not reply with plain text.`,
    tools: ["read", "grep", "find", "ls"],
    outputSchema: MilestonePlan,
    submitDescription: "Submit the milestone plan (2-6 milestones).",
    maxToolCalls: 16,
    validate: (p) => validateMilestones(p, brief),
  };
}

export function renderMilestonePrompt(args: { task: string; brief: TaskBrief; context: string }): string {
  return `## Task
${args.task.trim()}

## Brief (tier: architectural)
${args.brief.summary}
${args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n")}

${args.context}

Plan the milestones now.`;
}

/** Human-readable plan, for the approval question and logs. */
export function renderMilestonePlan(p: MilestonePlan): string {
  const ms = p.milestones.map((m) => `${m.id}. ${m.title} — ${m.goal}\n   Delivers: ${m.requirementIds.join(", ") || "-"}; done when: ${m.exitCriteria.join("; ")}`).join("\n");
  return `${p.approach}\n\n${ms}${p.risks.length ? `\n\nRisks: ${p.risks.join("; ")}` : ""}`;
}
