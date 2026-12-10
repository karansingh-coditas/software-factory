/**
 * Commit Composer (BLUEPRINT §11.3): writes commit messages for commits whose CONTENT was decided
 * deterministically. Matches the repository's message style; a deterministic fallback always exists.
 */
import { Type, type Static } from "typebox";
import type { AgentSpec } from "@factory/pi-runtime";

export const CONVENTIONAL = /^(feat|fix|refactor|perf|test|tests|docs|chore|build|ci|style|revert)(\([^)]+\))?!?: \S/;

export interface MessageStyle {
  conventional: boolean;
  /** A few real subjects from the repository, shown as examples. */
  examples: string[];
}

/** Conventional Commits if most recent subjects use it, or if there is too little history to tell. */
export function detectMessageStyle(subjects: string[]): MessageStyle {
  const real = subjects.filter((s) => !/^(Merge |Initial commit|Initial fixture)/i.test(s));
  const conventional = real.length < 3 || real.filter((s) => CONVENTIONAL.test(s)).length / real.length >= 0.4;
  return { conventional, examples: real.slice(0, 8) };
}

export const CommitMessages = Type.Object({
  messages: Type.Array(
    Type.Object({
      id: Type.String({ description: "Commit id, e.g. C1" }),
      subject: Type.String({ description: "One line, imperative mood, at most 72 characters" }),
      body: Type.String({ description: "What changed and why, 1-4 short lines; may be empty" }),
    }),
  ),
});
export type CommitMessages = Static<typeof CommitMessages>;

export interface CommitDraft {
  id: string;
  /** Unit titles and intents this commit contains. */
  units: { title: string; intent: string }[];
  files: string[];
  insertions: number;
  deletions: number;
  diffExcerpt: string;
}

export function composerSpec(ids: string[], style: MessageStyle): AgentSpec<typeof CommitMessages> {
  return {
    role: "composer",
    systemPrompt: `You write git commit messages for an autonomous software factory. The content of each commit is already decided; you only describe it.

Rules:
- Subject: one line, imperative mood ("add", "fix"), at most 72 characters, no trailing period.
${style.conventional ? '- Use Conventional Commits: "type(optional-scope): description" with type feat, fix, refactor, test, docs, chore, perf, build or ci.' : "- Follow the style of the repository's existing commit subjects shown in the task."}
- Body: what changed and why, in 1-4 short lines. Do not list every file. No markdown headings.
- Write one message per commit id. Call submit_result; do not reply with plain text.`,
    tools: [],
    outputSchema: CommitMessages,
    submitDescription: `Submit one message for each of: ${ids.join(", ")}.`,
    maxToolCalls: 3,
    validate: (r) => {
      const problems: string[] = [];
      const got = r.messages.map((m) => m.id);
      const missing = ids.filter((id) => !got.includes(id));
      if (missing.length) problems.push(`Missing messages for: ${missing.join(", ")}.`);
      for (const m of r.messages) {
        if (m.subject.length > 72) problems.push(`${m.id}: subject is ${m.subject.length} characters; shorten to at most 72.`);
        if (/\n/.test(m.subject)) problems.push(`${m.id}: subject must be one line.`);
        if (style.conventional && !CONVENTIONAL.test(m.subject)) problems.push(`${m.id}: subject must look like "feat: add ..." (Conventional Commits).`);
      }
      return problems;
    },
  };
}

export function renderComposerPrompt(args: { task: string; drafts: CommitDraft[]; style: MessageStyle }): string {
  const commits = args.drafts
    .map((d) => `### ${d.id}\nUnits: ${d.units.map((u) => `${u.title} — ${u.intent}`).join("; ")}\nFiles (+${d.insertions}/-${d.deletions}): ${d.files.join(", ")}\n\`\`\`diff\n${d.diffExcerpt}\n\`\`\``)
    .join("\n\n");
  return `## Overall task
${args.task.trim()}

## Existing commit subjects in this repository
${args.style.examples.length ? args.style.examples.map((s) => `- ${s}`).join("\n") : "- (no history)"}

## Commits to describe (in order)
${commits}

Write the messages now.`;
}

const TYPE_BY_TASK: Record<string, string> = { bugfix: "fix", feature: "feat", refactor: "refactor", chore: "chore", docs: "docs", new_project: "feat" };

/** Deterministic messages: used when the Composer fails, and as the starting point users can edit. */
export function fallbackMessage(draft: CommitDraft, taskType: string, style: MessageStyle, isReviewOnly: boolean): { subject: string; body: string } {
  const title = isReviewOnly ? "address review findings" : draft.units.map((u) => u.title).join("; ");
  const desc = title.charAt(0).toLowerCase() + title.slice(1).replace(/\.$/, "");
  const type = isReviewOnly ? "chore" : TYPE_BY_TASK[taskType] ?? "chore";
  const prefix = style.conventional ? `${type}: ` : "";
  const max = 72 - prefix.length;
  const subject = `${prefix}${desc.length > max ? `${desc.slice(0, max - 1).trimEnd()}…` : desc}`;
  const body = isReviewOnly ? "Follow-up changes requested during automated review." : draft.units.map((u) => u.intent).join("\n");
  return { subject: style.conventional ? subject : subject.charAt(0).toUpperCase() + subject.slice(1), body };
}
