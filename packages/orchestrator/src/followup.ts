/**
 * Human-in-the-loop follow-ups (BLUEPRINT §10). A run that needed input, or escalated, is continued by a
 * new run whose task carries the human's answers or guidance. Re-running is cheap (triage precedes any
 * code change) and keeps every run immutable and auditable.
 */
import type { HumanQuestion } from "@factory/core";

export const ANSWERS_HEADING = "## Answers to your earlier questions";
export const GUIDANCE_HEADING = "## Guidance after the previous attempt";

/** Strip earlier answer/guidance sections so follow-ups of follow-ups do not accumulate duplicates. */
function baseTask(task: string): string {
  const cut = [ANSWERS_HEADING, GUIDANCE_HEADING].map((h) => task.indexOf(`\n${h}`)).filter((i) => i >= 0);
  return (cut.length ? task.slice(0, Math.min(...cut)) : task).trim();
}

export function taskWithAnswers(task: string, questions: HumanQuestion[], answers: Record<string, string>): string {
  const missing = questions.filter((q) => q.blocking && !answers[q.id]?.trim());
  if (missing.length) throw new Error(`Answer every blocking question: ${missing.map((q) => q.id).join(", ")}`);
  const lines = questions
    .filter((q) => answers[q.id]?.trim())
    .map((q) => {
      const a = answers[q.id]!.trim();
      const option = q.options.find((o) => o.id === a);
      return `- ${q.question}\n  Answer: ${option ? `${option.label} (${option.tradeoffs})` : a}`;
    });
  return `${baseTask(task)}\n\n${ANSWERS_HEADING}\n${lines.join("\n")}`;
}

export function taskWithGuidance(task: string, guidance: string, previousOutcome?: string): string {
  if (!guidance.trim()) throw new Error("Guidance is empty");
  const prev = previousOutcome ? `The previous attempt ended with: ${previousOutcome.slice(0, 600)}\n\n` : "";
  return `${baseTask(task)}\n\n${GUIDANCE_HEADING}\n${prev}${guidance.trim()}`;
}
