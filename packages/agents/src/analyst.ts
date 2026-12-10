/**
 * Failure Analyst (BLUEPRINT §3.2): turns raw check output into precise fix tasks, so the fixer gets
 * "orderService.js: cancelOrder does not release stock" instead of 200 lines of test runner output.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FailureAnalysis, type FixTask, type WorkUnit } from "@factory/core";
import type { AgentSpec } from "@factory/pi-runtime";
import type { CommandResult } from "@factory/validation";

export const ANALYST_SYSTEM_PROMPT = `You are the Failure Analyst of an autonomous software factory. You do not change code.

A change was made and some checks (build, lint or tests) that passed before now fail. Find the cause.

How to work:
1. Read the failing output: find the failing test names, assertion messages, stack traces and file:line references.
2. Open the code those point to (and the test, to see what it expects).
3. Decide what is actually wrong. Usually the new code is wrong; sometimes a test the change added is wrong.
4. Submit fix tasks: one per distinct cause, each naming the file, the precise problem and the fix.

Be specific: "pricing.js: free shipping threshold compares the subtotal before discounts; use the discounted net" — not "fix the tests". Do not reply with plain text; call submit_result.`;

export function analystSpec(ws: string): AgentSpec<typeof FailureAnalysis> {
  return {
    role: "analyst",
    systemPrompt: ANALYST_SYSTEM_PROMPT,
    tools: ["read", "grep", "find", "ls"],
    outputSchema: FailureAnalysis,
    submitDescription: "Submit the fix tasks.",
    maxToolCalls: 12,
    validate: (a) => a.fixTasks.filter((t) => !existsSync(join(ws, t.file))).map((t) => `"${t.file}" does not exist; use a path relative to the repository root.`),
  };
}

export function renderAnalysisPrompt(args: { unit: WorkUnit; failures: CommandResult[]; diff: string; maxChars: number }): string {
  const blocks = args.failures.map((f) => `### ${f.kind}: \`${f.command}\` (exit ${f.timedOut ? "timeout" : f.exitCode})\n\`\`\`\n${f.outputTail.slice(-3000)}\n\`\`\``).join("\n\n");
  const diff = args.diff.length > args.maxChars ? `${args.diff.slice(0, args.maxChars)}\n… (truncated)` : args.diff;
  return `## Unit being implemented
${args.unit.id} — ${args.unit.title}
${args.unit.intent}

## Failing checks (they passed before this change)
${blocks}

## The change so far
\`\`\`diff
${diff}
\`\`\`

Find the cause and submit fix tasks.`;
}

export function renderFixTasksPrompt(args: { unit: WorkUnit; tasks: FixTask[]; failures: CommandResult[]; attempt: number; checkKinds: string[] }): string {
  const list = args.tasks.map((t, i) => `${i + 1}. ${t.file}: ${t.problem}\n   Fix: ${t.suggestedFix}`).join("\n");
  const tails = args.failures.map((f) => `### ${f.kind} (exit ${f.timedOut ? "timeout" : f.exitCode})\n\`\`\`\n${f.outputTail.slice(-1500)}\n\`\`\``).join("\n\n");
  return `Your change for unit ${args.unit.id} (${args.unit.title}) is applied, but checks that passed before now fail.

## Diagnosis
${list}

## Raw output (end)
${tails}

Fix these problems, keeping the unit's acceptance criteria satisfied:
${args.unit.acceptanceCriteria.map((c) => `- ${c.id}: ${c.text}`).join("\n")}

Run the checks again with run_check (${args.checkKinds.join(", ") || "none"}), then call submit_result with unitId "${args.unit.id}". (Fix attempt ${args.attempt}.)`;
}
