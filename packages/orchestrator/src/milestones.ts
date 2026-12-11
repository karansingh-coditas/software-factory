/**
 * Architectural tier (BLUEPRINT §8.2): milestones, each planned and reviewed like a complex task, after a human
 * approved the milestone plan.
 *
 * Approval uses the normal question flow: the first run plans milestones and stops with an
 * "authorization" question; answering it starts a follow-up run, which loads the approved plan from its
 * parent run (never from the task text, so a plan cannot be smuggled in) and executes it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { milestonePlannerSpec, plannerSpec, renderMilestonePlan, renderMilestonePrompt, renderPlanPrompt, type MilestonePlan } from "@factory/agents";
import type { HumanQuestion, Plan, TaskBrief, WorkUnit } from "@factory/core";
import { changedBetween } from "@factory/git";
import type { RunContext } from "./context.ts";
import { ANSWERS_HEADING } from "./followup.ts";
import { reviewAndCorrect } from "./review.ts";
import type { ReviewSummary, UnitOutcome } from "./types.ts";
import { executeUnits, type OnChanges, type UnitsResult } from "./units.ts";
import { foldChanges } from "./replan.ts";

export const MILESTONE_QUESTION_ID = "Q-milestones";
const APPROVE = { id: "approve", label: "Approve the milestone plan", tradeoffs: "The factory implements the milestones in order and reviews each one; you still approve the commits." };
const DECLINE = { id: "decline", label: "Do not implement this plan", tradeoffs: "Nothing is changed. Retry with guidance to get a different plan." };

export type MilestoneGate =
  | { kind: "approved"; plan: MilestonePlan }
  | { kind: "ask"; question: HumanQuestion; plan: MilestonePlan }
  | { kind: "declined" }
  | { kind: "failed"; error: string };

/** Approved plan from the parent run, if the user approved it there. */
function approvedFromParent(ctx: RunContext): MilestonePlan | "declined" | undefined {
  const { opts } = ctx;
  if (!opts.parentRunId || !opts.task.includes(ANSWERS_HEADING)) return undefined;
  const answers = opts.task.slice(opts.task.indexOf(ANSWERS_HEADING));
  const file = join(opts.rt.config.homeDir, "runs", opts.parentRunId, "artifacts", "milestone_plan.json");
  if (!existsSync(file)) return undefined;
  if (answers.includes(`Answer: ${DECLINE.label}`)) return "declined";
  if (!answers.includes(`Answer: ${APPROVE.label}`)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as MilestonePlan;
}

export async function milestoneGate(ctx: RunContext, args: { brief: TaskBrief; context: string }): Promise<MilestoneGate> {
  const parent = approvedFromParent(ctx);
  if (parent === "declined") return { kind: "declined" };
  if (parent) {
    ctx.save("milestone_plan.json", parent);
    ctx.emit({ type: "info", message: `executing the milestone plan approved in run ${ctx.opts.parentRunId}: ${parent.milestones.map((m) => `${m.id} ${m.title}`).join(" | ")}` });
    return { kind: "approved", plan: parent };
  }
  ctx.emit({ type: "stage", stage: "plan", status: "start", detail: "architectural task: milestones" });
  const out = await ctx.agent(milestonePlannerSpec(args.brief), renderMilestonePrompt({ task: ctx.opts.task, brief: args.brief, context: args.context }));
  if (!out.ok) return { kind: "failed", error: `Planner produced no milestone plan (${out.reason}${out.error ? `: ${out.error}` : ""})` };
  ctx.save("milestone_plan.json", out.value);
  ctx.emit({ type: "stage", stage: "plan", status: "done", detail: `${out.value.milestones.length} milestones, awaiting your approval` });
  return {
    kind: "ask",
    plan: out.value,
    question: {
      id: MILESTONE_QUESTION_ID,
      kind: "authorization",
      context: `This is an architectural change, so it is split into milestones and needs your approval before any code changes.\n\n${renderMilestonePlan(out.value)}`,
      question: "Approve this milestone plan?",
      options: [APPROVE, DECLINE],
      recommendedOptionId: APPROVE.id,
      blocking: true,
    },
  };
}

export interface MilestonesResult {
  units: UnitsResult;
  /** All units of all milestones, with milestone-prefixed ids (M1-U1, ...). */
  plan: Plan;
  review: ReviewSummary;
}

const prefixed = (m: string, u: WorkUnit): WorkUnit => ({ ...u, id: `${m}-${u.id}`, dependsOn: u.dependsOn.map((d) => `${m}-${d}`) });

/** Plan (as a complex task), implement and review each milestone in order, on top of the previous one. */
export async function runMilestones(
  ctx: RunContext,
  args: { task: string; brief: TaskBrief; milestones: MilestonePlan; contextFor: (query: string) => string; explorerRelated: string[]; explorerNotes?: string; start?: UnitOutcome },
): Promise<MilestonesResult> {
  const all: WorkUnit[] = [];
  const outcomes: UnitOutcome[] = args.start ? [args.start] : [];
  const review: ReviewSummary = { rounds: 0, resolved: 0, remaining: [], notes: [] };
  let start = args.start;
  let head = ctx.baseSha!;
  let last: UnitsResult | undefined;
  const n = args.milestones.milestones.length;

  for (const [i, m] of args.milestones.milestones.entries()) {
    const label = `${m.id}/${n} ${m.title}`;
    const reqs = args.brief.requirements.filter((r) => m.requirementIds.includes(r.id));
    const mBrief: TaskBrief = { ...args.brief, summary: `${m.title}: ${m.goal}`, requirements: reqs.length ? reqs : args.brief.requirements.slice(0, 1) };
    const doneText = args.milestones.milestones.slice(0, i).map((x) => `- ${x.id} ${x.title} (done)`).join("\n");
    const mTask = `${args.task.trim()}

## Current milestone ${m.id} of ${n}: ${m.title}
Goal: ${m.goal}
Done when: ${m.exitCriteria.join("; ")}
${doneText ? `\nAlready done:\n${doneText}\n` : ""}
Later milestones (NOT now): ${args.milestones.milestones.slice(i + 1).map((x) => `${x.id} ${x.title}`).join("; ") || "none"}`;

    ctx.emit({ type: "stage", stage: "plan", status: "start", detail: `milestone ${label}` });
    const query = `${m.title}\n${m.goal}\n${reqs.map((r) => r.text).join("\n")}`;
    const planOut = await ctx.agent(plannerSpec(ctx.ws, mBrief, "complex"), renderPlanPrompt({ task: mTask, brief: mBrief, tier: "complex", context: args.contextFor(query), ...(args.explorerNotes ? { explorerNotes: args.explorerNotes } : {}) }));
    if (!planOut.ok) {
      return { units: { ok: false, outcomes, head, error: `Planner produced no plan for milestone ${m.id} (${planOut.reason})` }, plan: { approach: args.milestones.approach, units: all, risks: [] }, review };
    }
    const mPlan: Plan = { ...planOut.value, units: planOut.value.units.map((u) => prefixed(m.id, u)) };
    ctx.save(`plan_${m.id}.json`, mPlan);
    all.push(...mPlan.units);
    ctx.emit({ type: "stage", stage: "plan", status: "done", detail: `${m.id}: ${mPlan.units.map((u) => `${u.id} ${u.title}`).join(" | ")}` });

    const milestoneBase = start?.snapshot ? start.snapshot : head;
    // A change request re-plans what is left of this milestone; the run re-triages once all milestones are
    // done (a milestone's brief is only a slice of the task's) and folds in anything still missing.
    const onChanges: OnChanges = async (st) => {
      const f = await foldChanges(ctx, { task: mTask, plan: st.plan, tier: "complex", outcomes: st.outcomes, remaining: st.remaining, context: args.contextFor(query), refresh: false, brief: mBrief });
      if (!f) return f;
      // Keep ids unique across milestones (M1-U3, ...), like the planned units.
      const fix = (u: WorkUnit) => (u.id.startsWith(`${m.id}-`) ? u : prefixed(m.id, { ...u, dependsOn: u.dependsOn.map((d) => d.replace(new RegExp(`^${m.id}-`), "")) }));
      const remaining = f.remaining.map(fix);
      const kept = f.plan.units.filter((u) => !f.remaining.includes(u));
      return { ...f, remaining, plan: { ...f.plan, units: [...kept, ...remaining] } };
    };
    last = await executeUnits(ctx, { task: mTask, brief: mBrief, plan: mPlan, explorerRelated: args.explorerRelated, ...(args.explorerNotes ? { explorerNotes: args.explorerNotes } : {}), ...(start ? { start } : {}), onChanges });
    if (last.plan && last.plan !== mPlan) all.splice(all.length - mPlan.units.length, mPlan.units.length, ...last.plan.units);
    const fresh = last.outcomes.filter((o) => o !== start && !outcomes.includes(o));
    outcomes.push(...fresh);
    if (!last.ok) return { units: { ...last, outcomes, error: `Milestone ${m.id} (${m.title}): ${last.error}` }, plan: { approach: args.milestones.approach, units: all, risks: [] }, review };
    head = last.head;

    // Each milestone is reviewed on its own changes, with all four concerns (complex tier).
    if (ctx.opts.review !== "off") {
      const rev = await reviewAndCorrect(ctx, { brief: mBrief, plan: mPlan, tier: "complex", head, newFiles: mPlan.units.flatMap((u) => u.newFiles), base: milestoneBase, label: `${m.id}_` });
      review.rounds += rev.summary.rounds;
      review.resolved += rev.summary.resolved;
      review.remaining.push(...rev.summary.remaining);
      review.notes.push(...rev.summary.notes);
      if (rev.verdict) last.verdict = rev.verdict;
      if (rev.head !== head) {
        // Review corrections become their own unit so the commit plan can attribute them to the milestone.
        const fix: UnitOutcome = { unitId: `${m.id}-fix`, title: `${m.title}: review corrections`, status: "done", attempts: 1, snapshot: rev.head, files: await changedBetween(ctx.ws, head, rev.head), outOfScope: [] };
        outcomes.push(fix);
        head = rev.head;
      }
      if (rev.summary.remaining.some((f) => f.severity === "blocking")) {
        ctx.emit({ type: "warn", message: `milestone ${m.id} still has blocking review findings; stopping before the next milestone` });
        break;
      }
    }
    start = { unitId: `${m.id}-end`, title: m.title, status: "done", attempts: 0, snapshot: head, files: [], outOfScope: [] };
    ctx.emit({ type: "info", message: `milestone ${m.id} done: ${m.title}` });
  }
  return { units: { ok: true, outcomes, head, ...(last?.verdict ? { verdict: last.verdict } : {}), ...(last?.lastRun ? { lastRun: last.lastRun } : {}) }, plan: { approach: args.milestones.approach, units: all, risks: args.milestones.risks }, review };
}
