/**
 * Explorer agent (BLUEPRINT §3.2): read-only. Given the brief and a repo map, names the files that must
 * change. Its answer seeds the context pack, so the Implementer starts in the right place.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import type { TaskBrief } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";

export const ExplorationResult = Type.Object({
  targetFiles: Type.Array(
    Type.Object({ path: Type.String({ description: "Existing file that must be modified" }), reason: Type.String() }),
    { description: "Files that must change to implement the task (usually 1-3)" },
  ),
  relatedFiles: Type.Array(
    Type.Object({ path: Type.String(), reason: Type.String() }),
    { description: "Files the implementer must read to understand the change (callers, helpers, tests)" },
  ),
  newFiles: Type.Array(Type.Object({ path: Type.String(), reason: Type.String() }), { description: "Files to create, if any" }),
  notes: Type.String({ description: "Key facts for the implementer: where the logic lives, helpers to reuse, pitfalls" }),
});
export type ExplorationResult = Static<typeof ExplorationResult>;

export const EXPLORER_SYSTEM_PROMPT = `You are the Explorer agent of an autonomous software factory. You do not change code.

Your job: find exactly where in this repository a task must be implemented.

How to work:
1. Read the task brief and the repository map (files with their main definitions).
2. The task may use different words than the code (for example "delivery" vs "shipping"). Think about what the code would call it, then confirm with grep/find/read.
3. Open the most likely files and confirm the logic really lives there. Follow calls to helpers when needed.
4. Prefer changing existing code over creating new files. Look for helpers that already exist and should be reused.
5. Call submit_result with the target files (must change), related files (must read), new files (if any) and short notes. Paths are relative to the repository root and must exist (except new files). Do not reply with plain text.`;

export function explorerSpec(ws: string): AgentSpec<typeof ExplorationResult> {
  return {
    role: "explorer",
    systemPrompt: EXPLORER_SYSTEM_PROMPT,
    tools: ["read", "grep", "find", "ls"],
    outputSchema: ExplorationResult,
    submitDescription: "Submit where the task must be implemented.",
    maxToolCalls: 16,
    validate: (r) => {
      const problems: string[] = [];
      for (const f of [...r.targetFiles, ...r.relatedFiles]) {
        if (!existsSync(join(ws, f.path))) problems.push(`"${f.path}" does not exist. Use paths relative to the repository root, as shown in the map.`);
      }
      if (r.targetFiles.length === 0 && r.newFiles.length === 0) problems.push("Name at least one target file or new file.");
      return problems;
    },
  };
}

export function renderExplorePrompt(args: { task: string; brief: TaskBrief; map: string; conventions: string }): string {
  const reqs = args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  return `## Task
${args.task.trim()}

## Brief
${args.brief.summary}
${reqs}

## Conventions
${args.conventions || "- (none detected)"}

## Repository map (most relevant first; "line: signature")
${args.map}

Find where this must be implemented, then submit.`;
}
