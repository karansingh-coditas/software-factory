/**
 * Reviewer agents (BLUEPRINT §9.3): read-only, one concern each, never shown the implementer's reasoning.
 * Small models review better against a narrow checklist than with an open-ended "review this".
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ReviewResult, type Plan, type ReviewConcern, type ReviewFinding, type TaskBrief } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";

export type ReviewPass = Exclude<ReviewConcern, "scope"> | "combined";

const CHECKLISTS: Record<ReviewPass, string> = {
  requirements: `For EVERY requirement in the brief, decide whether the diff implements it: covered, partial or missing. Give evidence (file and function). Fill "coverage" with one entry per requirement.
A missing or partial requirement is a "blocking" finding with its requirementId.`,
  correctness: `Look for defects that make the new behaviour wrong: inverted or off-by-one conditions, unhandled cases named in the requirements, wrong values returned, state not updated, errors swallowed, code paths that cannot work (undefined variables, wrong imports, wrong function names).
Only report a problem you can point to in a specific file and line. Leave "coverage" empty.`,
  conventions: `Compare the changed code with the repository conventions listed above and with the surrounding code: module/import style, naming, error handling, file placement, formatting.
These are "minor" unless they break something. Leave "coverage" empty.`,
  tests: `Check that each new or changed behaviour has a test that would fail without the change, placed and written like the existing tests. Missing tests for a requirement are "major". Weak or redundant tests are "minor". Leave "coverage" empty.`,
  combined: `Check, in order: (1) every requirement is implemented — fill "coverage" with one entry per requirement; (2) no defects in the new code; (3) the change follows the repository conventions; (4) new behaviour is tested.`,
};

export function reviewerSystemPrompt(pass: ReviewPass): string {
  return `You are a ${pass === "combined" ? "code" : pass} reviewer in an autonomous software factory. You do not change code.

You review a finished change (a unified diff) against its task brief. You may read files and grep the repository to check how the changed code is used.

Checklist:
${CHECKLISTS[pass]}

Severity:
- blocking: a requirement is not met, or the code is broken.
- major: a likely bug, or a requirement without a test.
- minor / nit: everything else.

Report only real, specific problems with a file (and line when you can). If the change is correct, report NO findings — an empty list is a good review. Do not invent problems or restate the diff. Use concern "${pass === "combined" ? "requirements|correctness|conventions|tests" : pass}".
When done, call submit_result. Do not reply with plain text.`;
}

export function reviewerSpec(pass: ReviewPass, brief: TaskBrief): AgentSpec<typeof ReviewResult> {
  const reqIds = new Set(brief.requirements.map((r) => r.id));
  const wantsCoverage = pass === "requirements" || pass === "combined";
  return {
    role: `reviewer-${pass}`,
    systemPrompt: reviewerSystemPrompt(pass),
    tools: ["read", "grep", "find", "ls"],
    outputSchema: ReviewResult,
    submitDescription: wantsCoverage ? "Submit findings and one coverage entry per requirement." : "Submit findings (possibly none). Leave coverage empty.",
    maxToolCalls: 14,
    validate: (r) => {
      const problems: string[] = [];
      if (wantsCoverage) {
        const got = new Set(r.coverage.map((c) => c.requirementId));
        const missing = [...reqIds].filter((id) => !got.has(id));
        if (missing.length) problems.push(`Add a coverage entry for: ${missing.join(", ")}.`);
      }
      return problems;
    },
  };
}

export function renderReviewPrompt(args: { brief: TaskBrief; plan: Plan; conventions: string; diff: string; files: string[]; maxDiffChars: number }): string {
  const reqs = args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  const units = args.plan.units.map((u) => `- ${u.id} ${u.title}`).join("\n");
  const diff = args.diff.length > args.maxDiffChars ? `${args.diff.slice(0, args.maxDiffChars)}\n… (diff truncated; read the files for the rest)` : args.diff;
  return `## Task brief
${args.brief.summary}
${reqs}

## Planned units
${units}

## Repository conventions
${args.conventions || "- (none detected)"}

## Changed files
${args.files.join("\n")}

## Diff
\`\`\`diff
${diff}
\`\`\`

Review the change now.`;
}

/**
 * Deterministic triage of review findings:
 * - blocking/major findings must point at an existing file, or they are downgraded to minor (small
 *   models produce vague "might be an issue" findings; those must not trigger rework);
 * - "missing" coverage always yields a blocking finding, even if the reviewer forgot to file one.
 */
export function normalizeFindings(ws: string, result: ReviewResult, newFiles: readonly string[]): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const f of result.findings) {
    const fileOk = !!f.file && (existsSync(join(ws, f.file)) || newFiles.includes(f.file));
    if ((f.severity === "blocking" || f.severity === "major") && !fileOk) {
      out.push({ ...f, severity: "minor", problem: `${f.problem} (downgraded: no valid file reference)` });
    } else out.push(f);
  }
  for (const c of result.coverage) {
    if (c.status === "covered") continue;
    if (out.some((f) => f.requirementId === c.requirementId && f.severity === "blocking")) continue;
    out.push({
      concern: "requirements",
      severity: c.status === "missing" ? "blocking" : "major",
      requirementId: c.requirementId,
      problem: `Requirement ${c.requirementId} is ${c.status}: ${c.evidence}`,
      suggestedFix: `Implement ${c.requirementId} fully.`,
    });
  }
  return out;
}

export function renderFindingsFixPrompt(args: { brief: TaskBrief; findings: ReviewFinding[]; round: number; checkKinds: string[] }): string {
  const list = args.findings
    .map((f, i) => `${i + 1}. [${f.severity}/${f.concern}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""}: ` : ""}${f.problem}\n   Suggested fix: ${f.suggestedFix}`)
    .join("\n");
  const reqs = args.brief.requirements.map((r) => `- ${r.id}: ${r.text}`).join("\n");
  return `Reviewers found problems in the change that is already applied in the workspace:

${list}

## Task brief
${args.brief.summary}
${reqs}

Fix every problem above without breaking anything else. Read the files first. Run the checks with run_check (${args.checkKinds.join(", ") || "none"}), then call submit_result with unitId "review-${args.round}".`;
}
