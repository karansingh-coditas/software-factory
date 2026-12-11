import { TaskBrief, TIER_INFO, TIERS } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";
import { renderRepoSummary, type RepoProfile } from "@factory/repo-intel";

export const TRIAGE_SYSTEM_PROMPT = `You are the Triage agent of an autonomous software factory.

Your job: turn a user's change request into a precise task brief for an engineer who will implement it in an existing repository.

Rules:
- Restate the request as concrete, testable requirements (R1, R2, ...). Keep the user's exact names for functions, flags, files and messages.
- Prefer reasonable assumptions over questions. Record each assumption (A1, A2, ...) with its impact.
- Ask a question ONLY if the task cannot be done safely without the answer. Mark it blocking=true only in that case. Most tasks need no questions.
- If an assumption is crucial (getting it wrong would change what gets built) and the ask_user tool is available, record the assumption AND call ask_user about it: the run continues with your assumption, and the user can correct it without stopping the run.
- If the request contains answers to earlier questions or guidance from a previous attempt, follow them and do NOT ask about those points again.
- Pick the tier by expected size and risk:
${TIERS.map((t) => `  - ${t}: ${TIER_INFO[t].description}`).join("\n")}
- title: a short heading of 2-5 words naming the change (e.g. "Modulus operator", "Login redirect fix"); summary: one sentence with the detail.
- taskType: bugfix (wrong behaviour), feature (new behaviour), refactor, chore, docs.
- You may look at files with read/ls/find/grep if the request mentions code you need to understand. Keep it brief: a few targeted reads (about 8 tool calls) are enough; detailed exploration happens later.
- When done, call submit_result with the brief. Do not reply with plain text.`;

export const triageSpec: AgentSpec<typeof TaskBrief> = {
  role: "triage",
  systemPrompt: TRIAGE_SYSTEM_PROMPT,
  tools: ["read", "ls", "find", "grep"],
  outputSchema: TaskBrief,
  submitDescription: "Submit the task brief for the request.",
  maxToolCalls: 16,
  validate: (b) => {
    const problems: string[] = [];
    const ids = b.requirements.map((r) => r.id);
    if (new Set(ids).size !== ids.length) problems.push("requirement ids must be unique");
    for (const q of b.questions) {
      if (q.recommendedOptionId && !q.options.some((o) => o.id === q.recommendedOptionId)) problems.push(`question ${q.id}: recommendedOptionId must match an option id`);
    }
    return problems;
  },
};

export function renderTriagePrompt(task: string, profile: RepoProfile): string {
  return `## Change request
${task.trim()}

## Repository
${renderRepoSummary(profile, 80)}
${profile.readmeExcerpt ? `\n## README (excerpt)\n${profile.readmeExcerpt}\n` : ""}
Produce the task brief now.`;
}
