/**
 * Architect (BLUEPRINT §4): for an EMPTY repository, choose the starting template and project name.
 * It picks from a fixed catalog; it never writes files. When the user did not name a stack and more than
 * one template fits, it lists alternatives and the factory asks the user (HITL decision).
 */
import { Type, type Static } from "typebox";
import type { AgentSpec } from "@factory/pi-runtime";

export const StackDecision = Type.Object({
  template: Type.String({ description: "Id of the chosen template from the catalog" }),
  projectName: Type.String({ description: "Short project name, lowercase-with-dashes" }),
  description: Type.String({ description: "One sentence describing the project, for README/package metadata" }),
  rationale: Type.String({ description: "Why this template fits the task, one or two sentences" }),
  stackSpecifiedByUser: Type.Boolean({ description: "true when the task itself names the language/framework/stack" }),
  alternatives: Type.Array(Type.Object({ template: Type.String(), why: Type.String() }), {
    description: "Other templates that would ALSO fit when the user did not specify a stack; empty when the choice is clear",
    maxItems: 2,
  }),
});
export type StackDecision = Static<typeof StackDecision>;

export function architectSpec(catalog: { id: string; label: string; description: string }[]): AgentSpec<typeof StackDecision> {
  const ids = catalog.map((t) => t.id);
  return {
    role: "architect",
    systemPrompt: `You are the Architect agent of an autonomous software factory. The repository is EMPTY: choose how the new project starts.

You choose ONE template from this catalog (you never write files yourself):
${catalog.map((t) => `- ${t.id}: ${t.label}. ${t.description}`).join("\n")}

Rules:
- If the task names a language, framework or stack, follow it (stackSpecifiedByUser: true) and pick the closest template.
- Otherwise pick the simplest template that fits, and list up to 2 alternatives ONLY if they would fit equally well
  (the user will then be asked). Prefer fewer dependencies.
- projectName: lowercase-with-dashes, derived from the task.
- Call submit_result; do not reply with plain text.`,
    tools: [],
    outputSchema: StackDecision,
    submitDescription: "Submit the stack decision.",
    maxToolCalls: 3,
    validate: (d) => {
      const problems: string[] = [];
      if (!ids.includes(d.template)) problems.push(`template must be one of: ${ids.join(", ")}.`);
      for (const a of d.alternatives) if (!ids.includes(a.template) || a.template === d.template) problems.push(`alternative "${a.template}" must be a different catalog id.`);
      if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(d.projectName)) problems.push("projectName must be lowercase letters, digits and dashes.");
      return problems;
    },
  };
}

export function renderArchitectPrompt(task: string): string {
  return `## Task for the new project
${task.trim()}

The repository is empty. Choose the starting template and submit your decision.`;
}
