/**
 * Checkpoints for mid-run change requests (see changes.ts): fold changes the brief or the plan has not
 * absorbed yet into them, between steps where the workspace is in a known-good state.
 */
import type { Plan, TaskBrief, Tier, WorkUnit } from "@factory/core";
import { MAX_UNITS, renderReplanPrompt, renderTriagePrompt, replannerSpec, triageSpec } from "@factory/agents";
import type { RunContext } from "./context.ts";
import { maxTier } from "./tiering.ts";
import type { UnitOutcome } from "./types.ts";

/** Rounds of "fold changes, implement, review" after the planned work, before the run stops taking changes. */
export const MAX_CHANGE_CYCLES = 3;

export const CHANGES_CLOSED = "The run is finishing (final checks and commit preparation) and no longer takes changes. Send this as guidance for a follow-up run once it ends.";

/**
 * Mark changes that both the brief and the plan have absorbed as applied. Returns the newly applied ones.
 * Call after a successful triage/plan/replan.
 */
export function settleChanges(ctx: RunContext, how: string): void {
  const absorbed = ctx.changes.unapplied().filter((c) => c.seenBy.includes("triage") && c.seenBy.some((r) => r === "planner" || r === "replanner"));
  if (!absorbed.length) return;
  ctx.changes.markApplied(absorbed.map((c) => c.id));
  for (const c of absorbed) ctx.emit({ type: "change", change: c, action: "applied", detail: how });
}

/**
 * Re-triage with every change so far, so requirements (and with them review) follow the change. The tier
 * never goes down. A blocking question would stop a run that already has work in progress, so it becomes
 * an assumption with the recommended answer instead; the user can send another change to correct it.
 * Keeps the old brief when triage fails.
 */
export async function refreshBrief(ctx: RunContext, task: string): Promise<TaskBrief> {
  const old = ctx.brief;
  if (!old || !ctx.profile) throw new Error("refreshBrief before triage");
  const pending = ctx.changes.notInBrief();
  if (!pending.length) return old;
  ctx.emit({ type: "stage", stage: "replan", status: "start", detail: `updating the requirements for ${pending.map((c) => c.id).join(", ")}` });
  const out = await ctx.agent(triageSpec, renderTriagePrompt(task, ctx.profile));
  if (!out.ok) {
    ctx.emit({ type: "stage", stage: "replan", status: "failed", detail: `triage produced no updated brief (${out.reason}); keeping the requirements, later steps still see the change` });
    // Do not try again at every checkpoint: the change stays in every later prompt.
    ctx.changes.markSeen(pending.map((c) => c.id), "triage");
    return old;
  }
  const nb = out.value;
  const assumed = nb.questions.map((q, i) => {
    const pick = q.options.find((o) => o.id === q.recommendedOptionId) ?? q.options[0];
    // Still ask, without stopping: the user can answer and the change flows back in.
    if (pick) ctx.questions.ask("triage", { question: q.question, context: q.context, kind: "crucial_assumption", options: q.options, recommendedOptionId: pick.id }, 0);
    return { id: `A${nb.assumptions.length + i + 1}`, text: `${q.question} → assumed: ${pick?.label ?? "the most conservative option"} (asked mid-run without stopping; answer it to override)`, impact: "medium" as const };
  });
  const brief: TaskBrief = { ...nb, tier: maxTier(old.tier, nb.tier), questions: [], assumptions: [...nb.assumptions, ...assumed] };
  ctx.brief = brief;
  ctx.save("task_brief.json", brief);
  const before = new Set(old.requirements.map((r) => r.text));
  const added = brief.requirements.filter((r) => !before.has(r.text));
  const removed = old.requirements.filter((r) => !brief.requirements.some((x) => x.text === r.text));
  ctx.emit({
    type: "stage",
    stage: "replan",
    status: "done",
    detail: `requirements: ${brief.requirements.length}${added.length ? `, new/changed: ${added.map((r) => r.id).join(", ")}` : ""}${removed.length ? `, dropped: ${removed.length}` : ""}${assumed.length ? `, ${assumed.length} question(s) turned into assumptions` : ""}`,
  });
  return brief;
}

export interface FoldState {
  task: string;
  plan: Plan;
  tier: Tier;
  /** Units finished so far (including a scaffold U0). */
  outcomes: readonly UnitOutcome[];
  /** Planned units not started yet. */
  remaining: readonly WorkUnit[];
  /** Task-level context for the replanner. */
  context: string;
  /** Re-triage first (false inside a milestone, whose brief is a slice of the task's). */
  refresh?: boolean;
  brief?: TaskBrief;
}

export interface Folded {
  brief: TaskBrief;
  plan: Plan;
  remaining: WorkUnit[];
}

/**
 * Fold pending changes into the brief and the remaining work. Returns undefined when nothing is pending.
 * On a replanner failure the remaining units are kept and the change is still marked applied (every later
 * prompt shows it), so a broken model cannot make the factory replan forever.
 */
export async function foldChanges(ctx: RunContext, s: FoldState): Promise<Folded | undefined> {
  if (!ctx.changes.notInPlan().length && !(s.refresh !== false && ctx.changes.notInBrief().length)) return undefined;
  const brief = s.refresh === false ? s.brief ?? ctx.brief! : await refreshBrief(ctx, s.task);
  const pending = ctx.changes.notInPlan();
  if (!pending.length) {
    settleChanges(ctx, "requirements updated");
    return { brief, plan: s.plan, remaining: [...s.remaining] };
  }
  const doneOutcomes = s.outcomes.filter((o) => o.status !== "failed");
  const doneUnits = doneOutcomes.map((o) => ({
    unit: s.plan.units.find((u) => u.id === o.unitId) ?? { id: o.unitId, title: o.title, intent: o.title, targetFiles: [], newFiles: [], dependsOn: [], requirementIds: [], acceptanceCriteria: [{ id: "AC1", text: o.title, check: "review" as const }] },
    summary: o.result?.summary ?? o.title,
    files: o.files.map((f) => f.path),
  }));
  const takenIds = [...new Set([...s.plan.units.map((u) => u.id), ...s.outcomes.map((o) => o.unitId)])].filter((id) => !s.remaining.some((u) => u.id === id));
  const maxUnits = Math.max(MAX_UNITS[s.tier], 3);
  ctx.emit({ type: "stage", stage: "replan", status: "start", detail: `re-planning the remaining work for ${pending.map((c) => c.id).join(", ")}` });
  const out = await ctx.agent(
    replannerSpec(ctx.ws, brief, takenIds, maxUnits),
    renderReplanPrompt({ task: s.task, brief, approach: s.plan.approach, done: doneUnits, remaining: [...s.remaining], takenIds, context: s.context }),
  );
  if (!out.ok) {
    ctx.emit({ type: "stage", stage: "replan", status: "failed", detail: `replanner produced no plan (${out.reason}); continuing with the current plan, later steps still see the change` });
    ctx.changes.markSeen(pending.map((c) => c.id), "replanner");
    if (s.refresh !== false) settleChanges(ctx, "kept the current plan (re-planning failed)");
    return { brief, plan: s.plan, remaining: [...s.remaining] };
  }
  const remaining = out.value.units;
  const plan: Plan = { approach: out.value.approach, units: [...s.plan.units.filter((u) => doneUnits.some((d) => d.unit.id === u.id)), ...remaining], risks: s.plan.risks };
  ctx.save(`replan_${pending.map((c) => c.id).join("_")}.json`, out.value);
  ctx.emit({
    type: "stage",
    stage: "replan",
    status: "done",
    detail: remaining.length ? `${remaining.map((u) => `${u.id} ${u.title}`).join(" | ")}${out.value.notes ? ` (${out.value.notes.slice(0, 200)})` : ""}` : `nothing left to do: the finished work already covers the change${out.value.notes ? ` (${out.value.notes.slice(0, 200)})` : ""}`,
  });
  if (s.refresh !== false) settleChanges(ctx, remaining.length ? `plan updated: ${remaining.map((u) => u.id).join(", ")}` : "already covered by the finished work");
  return { brief, plan, remaining };
}
