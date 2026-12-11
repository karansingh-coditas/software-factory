/**
 * Typed artifacts passed between factory stages and agents (BLUEPRINT §3.3).
 * TypeBox schemas double as TS types, runtime validators, and `submit_result` tool parameters.
 *
 * Phase 0 defines the contracts the first agents need; the rest land with their stages.
 */
import { Type, type Static } from "typebox";

/**
 * Task size, smallest first. It decides how much process a run gets: trivial and routine tasks are one
 * unit with no planner and a single review pass; moderate and complex tasks are planned into units and
 * reviewed per concern; architectural tasks are split into milestones that need human approval.
 */
export const TIERS = ["trivial", "routine", "moderate", "complex", "architectural"] as const;
export const Tier = Type.Union([Type.Literal("trivial"), Type.Literal("routine"), Type.Literal("moderate"), Type.Literal("complex"), Type.Literal("architectural")]);
export type Tier = Static<typeof Tier>;

/** Display name and meaning of each tier (shown in the UI, and given to Triage to choose from). */
export const TIER_INFO: Record<Tier, { label: string; description: string }> = {
  trivial: { label: "Trivial", description: "Boilerplate, copy changes, or minor config updates." },
  routine: { label: "Routine", description: "Well-defined tasks using existing patterns." },
  moderate: { label: "Moderate", description: "Multi-file changes requiring new logic or tests." },
  complex: { label: "Complex", description: "Cross-system integration, data migrations, or tricky debugging." },
  architectural: { label: "Architectural", description: "High-risk system design, scaling bottlenecks, or major refactors." },
};

/** Tiers implemented as a single unit without a planning call. */
export const isSingleUnitTier = (t: Tier) => t === "trivial" || t === "routine";

/** Tier ids before the rename (S/M/L/XL), as stored by older runs. */
const LEGACY_TIER: Record<string, Tier> = { S: "routine", M: "moderate", L: "complex", XL: "architectural" };

/** A stored tier (current or legacy id) as a current one; undefined for anything else. */
export function normalizeTier(t: unknown): Tier | undefined {
  if (typeof t !== "string") return undefined;
  if ((TIERS as readonly string[]).includes(t)) return t as Tier;
  return LEGACY_TIER[t];
}

export const HumanQuestion = Type.Object({
  id: Type.String(),
  kind: Type.Union([Type.Literal("clarification"), Type.Literal("decision"), Type.Literal("authorization")]),
  context: Type.String({ description: "What the factory already knows, stated plainly" }),
  question: Type.String(),
  options: Type.Array(
    Type.Object({ id: Type.String(), label: Type.String(), tradeoffs: Type.String() }),
    { minItems: 2, maxItems: 4 },
  ),
  recommendedOptionId: Type.Optional(Type.String()),
  blocking: Type.Boolean(),
});
export type HumanQuestion = Static<typeof HumanQuestion>;

export const TaskBrief = Type.Object({
  summary: Type.String({ description: "One sentence describing the task" }),
  title: Type.Optional(Type.String({ description: "Short heading for the task: 2-5 words, no trailing period (e.g. 'Modulus operator')" })),
  taskType: Type.Union([
    Type.Literal("bugfix"),
    Type.Literal("feature"),
    Type.Literal("refactor"),
    Type.Literal("chore"),
    Type.Literal("docs"),
    Type.Literal("new_project"),
  ]),
  requirements: Type.Array(
    Type.Object({
      id: Type.String({ description: "R1, R2, ..." }),
      text: Type.String(),
      source: Type.Union([Type.Literal("user"), Type.Literal("inferred")]),
    }),
    { minItems: 1 },
  ),
  assumptions: Type.Array(
    Type.Object({
      id: Type.String({ description: "A1, A2, ..." }),
      text: Type.String(),
      impact: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    }),
  ),
  questions: Type.Array(HumanQuestion, { description: "Only questions that truly block progress" }),
  tier: Tier,
  tierSignals: Type.Array(Type.String(), { description: "Why this tier was chosen" }),
  outOfScope: Type.Array(Type.String()),
});
export type TaskBrief = Static<typeof TaskBrief>;

export const UnitResult = Type.Object({
  unitId: Type.String(),
  status: Type.Union([Type.Literal("done"), Type.Literal("partial"), Type.Literal("blocked")]),
  filesChanged: Type.Array(Type.String()),
  summary: Type.String(),
  testsAddedOrUpdated: Type.Array(Type.String()),
  blockers: Type.Optional(Type.Array(Type.String())),
});
export type UnitResult = Static<typeof UnitResult>;

// ── Planning (BLUEPRINT §8) ──────────────────────────────────────────────────

export const AcceptanceCriterion = Type.Object({
  id: Type.String({ description: "AC1, AC2, ..." }),
  text: Type.String({ description: "Observable behaviour that proves the unit works" }),
  check: Type.Union([Type.Literal("test"), Type.Literal("build"), Type.Literal("review")]),
});

export const WorkUnit = Type.Object({
  id: Type.String({ description: "U1, U2, ... in implementation order" }),
  title: Type.String({ description: "Imperative, <= 60 chars; becomes the commit subject" }),
  intent: Type.String({ description: "What to change and why, <= 5 sentences" }),
  targetFiles: Type.Array(Type.String(), { description: "Existing files this unit modifies" }),
  newFiles: Type.Array(Type.String(), { description: "Files this unit creates" }),
  dependsOn: Type.Array(Type.String(), { description: "Ids of earlier units this one builds on" }),
  requirementIds: Type.Array(Type.String(), { description: "Brief requirement ids this unit satisfies" }),
  acceptanceCriteria: Type.Array(AcceptanceCriterion, { minItems: 1 }),
});
export type WorkUnit = Static<typeof WorkUnit>;

export const Plan = Type.Object({
  approach: Type.String({ description: "The overall approach in 2-4 sentences" }),
  units: Type.Array(WorkUnit, { minItems: 1 }),
  risks: Type.Array(Type.String()),
});
export type Plan = Static<typeof Plan>;

// ── Review & correction (BLUEPRINT §9) ───────────────────────────────────────

export const ReviewConcern = Type.Union([
  Type.Literal("requirements"),
  Type.Literal("correctness"),
  Type.Literal("conventions"),
  Type.Literal("tests"),
  Type.Literal("scope"),
]);
export type ReviewConcern = Static<typeof ReviewConcern>;

export const Severity = Type.Union([Type.Literal("blocking"), Type.Literal("major"), Type.Literal("minor"), Type.Literal("nit")]);
export type Severity = Static<typeof Severity>;

export const ReviewFinding = Type.Object({
  concern: ReviewConcern,
  severity: Severity,
  file: Type.Optional(Type.String({ description: "File the problem is in (required for blocking/major)" })),
  line: Type.Optional(Type.Integer()),
  requirementId: Type.Optional(Type.String()),
  problem: Type.String(),
  suggestedFix: Type.String(),
});
export type ReviewFinding = Static<typeof ReviewFinding>;

export const RequirementCoverage = Type.Object({
  requirementId: Type.String(),
  status: Type.Union([Type.Literal("covered"), Type.Literal("partial"), Type.Literal("missing")]),
  evidence: Type.String({ description: "Where in the diff it is implemented (file and function), or what is missing" }),
});
export type RequirementCoverage = Static<typeof RequirementCoverage>;

export const ReviewResult = Type.Object({
  findings: Type.Array(ReviewFinding),
  coverage: Type.Array(RequirementCoverage, { description: "One entry per requirement (requirements review only; otherwise empty)" }),
});
export type ReviewResult = Static<typeof ReviewResult>;

export const FixTask = Type.Object({
  file: Type.String(),
  problem: Type.String({ description: "The precise cause, e.g. 'cancelOrder does not release stock'" }),
  suggestedFix: Type.String(),
});
export type FixTask = Static<typeof FixTask>;

export const FailureAnalysis = Type.Object({
  fixTasks: Type.Array(FixTask, { minItems: 1 }),
  preexistingOrFlaky: Type.Boolean({ description: "True only if the failure is unrelated to the change" }),
});
export type FailureAnalysis = Static<typeof FailureAnalysis>;
