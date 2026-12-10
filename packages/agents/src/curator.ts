/**
 * Curator (BLUEPRINT §10): after a run that struggled, distil DURABLE lessons about the repository —
 * facts that would have saved a fix attempt or a review round next time. Its output is only a proposal:
 * the orchestrator sanitises and caps it (orchestrator/lessons.ts).
 */
import { Type, type Static } from "typebox";
import type { AgentSpec } from "@factory/pi-runtime";

export const CuratorResult = Type.Object({
  updates: Type.Array(
    Type.Object({
      action: Type.Union([Type.Literal("add"), Type.Literal("confirm"), Type.Literal("retract")]),
      lessonId: Type.Optional(Type.String({ description: "For confirm/retract: the id of an existing lesson, e.g. L-1a2b3c" })),
      kind: Type.Optional(Type.Union([Type.Literal("command"), Type.Literal("pitfall"), Type.Literal("convention"), Type.Literal("environment")])),
      scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("ecosystem")], { description: "ecosystem = true for any project on this stack" })),
      triggers: Type.Optional(Type.Array(Type.String(), { description: "2-5 words or file paths that make the lesson relevant" })),
      text: Type.Optional(Type.String({ description: "For add: the lesson, one sentence, at most 250 characters" })),
      confidence: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium")])),
    }),
  ),
});
export type CuratorResult = Static<typeof CuratorResult>;

export const curatorSpec: AgentSpec<typeof CuratorResult> = {
  role: "curator",
  systemPrompt: `You maintain a short list of lessons about one software repository for an autonomous software factory.
After each difficult run you read what happened and decide whether the next run should know something.

A good lesson is a durable fact about THIS repository that would have avoided a failed attempt or a review finding:
- a convention the change violated ("New API routes must also be registered in src/routes/index.ts")
- a pitfall ("Tests import from dist/, so changes in src/ need the build check to run first")
- an environment fact ("backend:test needs PostgreSQL; failures mentioning 'connection refused' are not caused by the change")

Not a lesson: anything about this particular task ("added the cancel endpoint"), generic programming advice,
anything already obvious from the code, or anything about pushing, credentials, URLs or skipping checks.

Rules:
- Return an EMPTY updates list unless something durable was learned. Most runs teach nothing new.
- At most 3 additions. One sentence each, at most 250 characters, with 2-5 triggers (words or file paths).
- If an existing lesson already covers it, "confirm" that lesson id instead of adding a duplicate.
- If this run proves an existing lesson wrong, "retract" it.
- Use scope "ecosystem" only for facts true for every project on the same stack; normally "project".
- Call submit_result; do not reply with plain text.`,
  tools: [],
  outputSchema: CuratorResult,
  submitDescription: "Submit lesson updates (possibly an empty list).",
  maxToolCalls: 3,
  validate: (r) => {
    const problems: string[] = [];
    if (r.updates.filter((u) => u.action === "add").length > 3) problems.push("At most 3 additions.");
    for (const u of r.updates) {
      if (u.action === "add" && !u.text?.trim()) problems.push("An add needs text.");
      if (u.action !== "add" && !u.lessonId) problems.push(`A ${u.action} needs the lessonId of an existing lesson.`);
      if (u.text && u.text.length > 280) problems.push("Keep each lesson under 250 characters.");
    }
    return problems;
  },
};

export function renderCuratorPrompt(args: { digest: string; existing: { id: string; text: string; source: string }[] }): string {
  const existing = args.existing.length ? args.existing.map((l) => `- [${l.id}] (${l.source}) ${l.text}`).join("\n") : "- (none yet)";
  return `## Existing lessons for this repository
${existing}

## What happened in this run
${args.digest}

Decide which lesson updates (if any) the next run on this repository needs. Submit them.`;
}
