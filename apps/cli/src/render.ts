/** Terminal rendering of run events: one compact line per meaningful step. */
import type { RunEvent, RunResult } from "@factory/orchestrator";

const STAGE_LABEL: Record<string, string> = {
  prepare: "Prepare", analyze: "Analyze", triage: "Triage", branch: "Branch",
  explore: "Explore", plan: "Plan", implement: "Implement", validate: "Validate", analyze_failure: "Diagnose",
  review: "Review", correct: "Correct", hygiene: "Hygiene", commit: "Commit",
};

function toolSummary(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (typeof a.path === "string") return `${name} ${a.path}`;
  if (typeof a.pattern === "string") return `${name} "${a.pattern}"`;
  if (typeof a.kind === "string") return `${name} ${a.kind}`;
  return name;
}

export function renderEvent(e: RunEvent, indent = ""): string | undefined {
  switch (e.type) {
    case "stage": {
      const label = STAGE_LABEL[e.stage] ?? e.stage;
      if (e.status === "start") return `${indent}▶ ${label}${e.detail ? ` — ${e.detail}` : ""}`;
      if (e.status === "done") return `${indent}✔ ${label}${e.detail ? ` — ${e.detail}` : ""}`;
      return `${indent}✖ ${label}${e.detail ? ` — ${e.detail}` : ""}`;
    }
    case "info":
      return `${indent}  · ${e.message}`;
    case "warn":
      return `${indent}  ⚠ ${e.message}`;
    case "check":
      return `${indent}  ${e.result.ok ? "✓" : "✗"} [${e.label}] ${e.result.kind}: ${e.result.command} (${(e.result.durationMs / 1000).toFixed(1)}s)`;
    case "finding": {
      const f = e.finding;
      const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : f.requirementId ? `${f.requirementId} ` : "";
      return `${indent}    [${f.severity}/${f.concern}] ${where}${f.problem.slice(0, 160)}`;
    }
    case "rate_limited":
      return `${indent}  ⏳ ${e.role} rate limited — waiting ${Math.round(e.waitMs / 1000)}s (retry ${e.attempt})`;
    case "agent": {
      const a = e.event;
      if (a.type === "tool_start" && a.toolName !== "submit_result") return `${indent}    ${a.role} → ${toolSummary(a.toolName, a.args)}`;
      if (a.type === "guard") return `${indent}    ${a.role} ⛔ blocked ${a.event.toolName}: ${a.event.reason}`;
      if (a.type === "reask") return `${indent}    ${a.role} ↻ asked again to submit (${a.attempt})`;
      return undefined;
    }
  }
}

export function renderResult(r: RunResult): string {
  const lines: string[] = [""];
  const head: Record<RunResult["status"], string> = {
    committed: "✅ Committed locally (not pushed)",
    needs_input: "❓ Needs your input before continuing",
    validation_failed: "❌ Checks still failing — nothing committed",
    no_changes: "⚪ No changes were made",
    escalated: "🟠 Escalated — needs a human decision, nothing committed",
    blocked_by_hygiene: "⛔ Blocked by diff hygiene — nothing committed",
    failed: "❌ Run failed",
  };
  lines.push(head[r.status]);
  if (r.error) lines.push(`   ${r.error}`);
  if (r.brief) lines.push(`   task:     ${r.brief.summary} (${r.brief.taskType}, tier ${r.tier ?? r.brief.tier})`);
  if (r.units?.length) {
    lines.push("   units:");
    for (const u of r.units) lines.push(`     ${u.status === "done" ? "✓" : u.status === "empty" ? "○" : "✗"} ${u.unitId} ${u.title} (${u.attempts} attempt${u.attempts === 1 ? "" : "s"}${u.files.length ? `, ${u.files.length} file(s)` : ""})`);
  }
  if (r.review) {
    lines.push(`   review:   ${r.review.rounds} round(s), ${r.review.resolved} finding(s) fixed, ${r.review.remaining.length} open, ${r.review.notes.length} minor`);
    for (const f of r.review.remaining) lines.push(`     open [${f.severity}] ${f.file ?? f.requirementId ?? ""}: ${f.problem.slice(0, 140)}`);
  }
  if (r.branch) lines.push(`   branch:   ${r.branch}`);
  if (r.commitSha) lines.push(`   commit:   ${r.commitSha.slice(0, 10)}  ${r.commitMessage?.split("\n")[0] ?? ""}`);
  if (r.diffStat) lines.push(`   changes:\n${r.diffStat.split("\n").map((l) => `     ${l}`).join("\n")}`);
  if (r.validation) {
    const v = r.validation.comparisons.map((c) => `${c.kind} ${c.verdict === "ok" ? "ok" : c.verdict.replace("_", " ")}`).join(", ");
    if (v) lines.push(`   checks:   ${v}`);
  }
  if (r.brief?.assumptions.length) lines.push(`   assumed:  ${r.brief.assumptions.map((a) => a.text).join("; ")}`);
  for (const q of r.questions ?? []) {
    lines.push(`   Q ${q.id}: ${q.question}`);
    for (const o of q.options) lines.push(`      - ${o.label}: ${o.tradeoffs}${q.recommendedOptionId === o.id ? " (recommended)" : ""}`);
  }
  lines.push(`   workspace: ${r.workspaceDir}`);
  lines.push(`   run log:   ${r.runDir}`);
  lines.push(`   usage:     ${r.usage.agentCalls} agent calls, ${r.usage.inputTokens} in / ${r.usage.outputTokens} out tokens, ${(r.durationMs / 1000).toFixed(0)}s`);
  return lines.join("\n");
}
