/**
 * Typed artifacts passed between factory stages and agents (BLUEPRINT §3.3).
 * TypeBox schemas double as TS types, runtime validators, and `submit_result` tool parameters.
 *
 * Phase 0 defines the contracts the first agents need; the rest land with their stages.
 */
import { Type, type Static } from "typebox";

export const Tier = Type.Union([Type.Literal("S"), Type.Literal("M"), Type.Literal("L"), Type.Literal("XL")]);
export type Tier = Static<typeof Tier>;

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
  taskType: Type.Union(
    ["bugfix", "feature", "refactor", "chore", "docs", "new_project"].map((t) => Type.Literal(t)),
  ),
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
