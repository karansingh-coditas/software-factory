import { UnitResult, type TaskBrief } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";
import { renderRepoSummary, type RepoProfile } from "@factory/repo-intel";
import type { CommandResult } from "@factory/validation";

export const IMPLEMENTER_SYSTEM_PROMPT = `You are the Implementer agent of an autonomous software factory. You change code in an existing repository to satisfy a task brief.

How to work:
1. Read the relevant files before editing them. The most relevant files are already shown in the task; use read/grep/find for anything else.
2. Make the smallest correct change that satisfies every requirement. Do not refactor, rename or reformat unrelated code.
3. Follow the repository's existing style, naming, module format and test conventions exactly.
4. Use the edit tool for changes to existing files (oldText must match the file exactly). Use write only for new files.
5. If the repository has tests, add or update tests that cover the requirements, next to the existing tests and in the same style.
6. Run the checks with run_check (for example kind "test") and fix any failure your change caused.
7. When everything passes, call submit_result. Do not reply with plain text.

Never edit files outside the repository, the .git directory, lockfiles, CI configuration or environment files.`;

export const implementerSpec: AgentSpec<typeof UnitResult> = {
  role: "implementer",
  systemPrompt: IMPLEMENTER_SYSTEM_PROMPT,
  tools: ["read", "edit", "write", "ls", "find", "grep"],
  outputSchema: UnitResult,
  submitDescription: 'Submit the unit result: unitId "U1", status, the files you changed, a one-paragraph summary, and the tests you added or updated.',
  maxToolCalls: 40,
  validate: (r) => (r.status === "done" && r.filesChanged.length === 0 ? ['status "done" requires at least one entry in filesChanged'] : []),
};

function renderBrief(brief: TaskBrief): string {
  const reqs = brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  const assumptions = brief.assumptions.length ? brief.assumptions.map((a) => `- ${a.id}: ${a.text}`).join("\n") : "- none";
  const oos = brief.outOfScope.length ? brief.outOfScope.map((o) => `- ${o}`).join("\n") : "- nothing listed";
  return `Summary: ${brief.summary}\nType: ${brief.taskType}\n\nRequirements:\n${reqs}\n\nAssumptions:\n${assumptions}\n\nOut of scope:\n${oos}`;
}

export function renderImplementPrompt(args: {
  task: string;
  brief: TaskBrief;
  profile: RepoProfile;
  context: string;
  checkKinds: string[];
  /** Where the Explorer agent says the change belongs. */
  explorerNotes?: string;
}): string {
  return `## Original request
${args.task.trim()}

## Task brief
${renderBrief(args.brief)}

## Repository
${renderRepoSummary(args.profile, 60)}

Checks you can run with run_check: ${args.checkKinds.length ? args.checkKinds.join(", ") : "none (no checks were discovered)"}
${args.explorerNotes ? `\n## Where to make the change (from exploration)\n${args.explorerNotes}\n` : ""}
${args.context}

Implement the task now.`;
}

export function renderFixPrompt(args: { brief: TaskBrief; failures: CommandResult[]; attempt: number; files?: string[] }): string {
  const blocks = args.failures
    .map((f) => `### ${f.kind}: \`${f.command}\` (exit ${f.timedOut ? "timeout" : f.exitCode})\n\`\`\`\n${f.outputTail.slice(-3500)}\n\`\`\``)
    .join("\n\n");
  return `Your change is already applied in the workspace, but these checks passed before your change and fail now:

${blocks}

## Task brief (unchanged)
${renderBrief(args.brief)}

${args.files?.length ? `Files involved in this task: ${args.files.join(", ")}\n\n` : ""}Fix the failures while keeping every requirement satisfied. Read the failing files first. Run the checks again with run_check, then call submit_result. (Fix attempt ${args.attempt}.)`;
}
