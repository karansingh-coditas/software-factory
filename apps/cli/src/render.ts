/** Terminal rendering of run events: one compact line per meaningful step. */
import type { CommitPlan, RunEvent, RunResult, RunState } from "@factory/orchestrator";

export function renderCommitPlan(plan: CommitPlan, indent = ""): string {
  const lines = [`${indent}Commit plan (${plan.commits.length} commit${plan.commits.length === 1 ? "" : "s"} on ${plan.branch}):`];
  for (const c of plan.commits) {
    lines.push(`${indent}  ${c.id}  ${c.subject}${c.editedByUser ? "  (edited)" : ""}`);
    lines.push(`${indent}      units ${c.unitIds.join(", ")} · ${c.files.length} file(s) +${c.insertions}/-${c.deletions}: ${c.files.join(", ")}`);
    for (const b of c.body.split("\n").filter(Boolean).slice(0, 6)) lines.push(`${indent}      | ${b}`);
  }
  return lines.join("\n");
}

export function renderRunState(s: RunState): string {
  return `${s.runId}  ${s.status.padEnd(17)} ${s.branch}  — ${s.brief.summary}`;
}

const STAGE_LABEL: Record<string, string> = {
  prepare: "Prepare", analyze: "Analyze", triage: "Triage", branch: "Branch",
  explore: "Explore", plan: "Plan", implement: "Implement", validate: "Validate", analyze_failure: "Diagnose",
  review: "Review", correct: "Correct", hygiene: "Hygiene", commit: "Commit", replan: "Re-plan",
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
      return `${indent}  ${e.result.ok ? "✓" : "✗"} [${e.label}] ${e.result.id ?? e.result.kind}: ${e.result.command} (${(e.result.durationMs / 1000).toFixed(1)}s)`;
    case "finding": {
      const f = e.finding;
      const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : f.requirementId ? `${f.requirementId} ` : "";
      return `${indent}    [${f.severity}/${f.concern}] ${where}${f.problem.slice(0, 160)}`;
    }
    case "rate_limited":
      return `${indent}  ⏳ ${e.role} rate limited — waiting ${Math.round(e.waitMs / 1000)}s (retry ${e.attempt})`;
    case "question": {
      const q = e.question;
      if (e.action === "asked") {
        const opts = q.options.map((o) => `${o.id}: ${o.label}${o.id === q.recommendedOptionId ? " (going with this)" : ""}`).join("  |  ");
        return `${indent}  ❓ ${q.id} from ${q.role} (the run does not wait): ${q.question}\n${indent}     ${q.context}\n${indent}     ${opts}\n${indent}     answer: ?${q.id} <option or text>`;
      }
      if (e.action === "answered") return `${indent}  ❓ ${q.id} answered: ${q.answer?.text ?? ""}`;
      return `${indent}  ❓ ${q.id} closed: the recommended option stands`;
    }
    case "report":
      return `\n${e.report.text.split("\n").map((l) => `${indent}  │ ${l}`).join("\n")}\n`;
    case "change":
      return e.action === "received"
        ? `${indent}  ✉ change ${e.change.id}${e.change.mode === "interrupt" ? " (interrupt)" : ""}: ${e.change.text.split("\n")[0]!.slice(0, 160)}`
        : `${indent}  ✉ change ${e.change.id} ${e.action}${e.detail ? ` — ${e.detail}` : ""}`;
    case "agent": {
      const a = e.event;
      if (a.type === "tool_start" && a.toolName !== "submit_result") return `${indent}    ${a.role} → ${toolSummary(a.toolName, a.args)}`;
      if (a.type === "guard") return `${indent}    ${a.role} ⚠️ blocked ${a.event.toolName}: ${a.event.reason}`;
      if (a.type === "reask") return `${indent}    ${a.role} ↻ asked again to submit (${a.attempt})`;
      if (a.type === "turn" && a.stopReason === "length") return `${indent}    ${a.role} ✂ reply cut off at the token limit (context ${a.contextTokens}/${a.contextWindow} tokens)`;
      if (a.type === "tool_end" && a.isError && a.error) return `${indent}    ${a.role} ✗ ${a.toolName}: ${a.error.split("\n")[0]}`;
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
    awaiting_approval: "📝 Ready — review the commit plan, then approve",
    pushed: "🚀 Pushed",
    cancelled: "⏹ Cancelled",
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
  if (r.commitShas?.length) lines.push(`   commits:  ${r.commitShas.length} on ${r.branch} (last ${r.commitShas.at(-1)!.slice(0, 10)})`);
  else if (r.commitSha) lines.push(`   commit:   ${r.commitSha.slice(0, 10)}  ${r.commitMessage?.split("\n")[0] ?? ""}`);
  if (r.status === "awaiting_approval" && r.commitPlan) {
    lines.push("");
    lines.push(renderCommitPlan(r.commitPlan, "   "));
    lines.push("");
    lines.push(`   Next:  factory commits ${r.runId}            (edit messages / merge commits)`);
    lines.push(`          factory approve ${r.runId}            (create the commits)`);
    lines.push(`          factory push ${r.runId}               (push ${r.branch}, asks for confirmation)`);
  }
  if (r.diffStat) lines.push(`   changes:\n${r.diffStat.split("\n").map((l) => `     ${l.trim()}`).join("\n")}`);
  if (r.validation) {
    const v = r.validation.comparisons.map((c) => `${c.kind} ${c.verdict === "ok" ? "ok" : c.verdict.replace("_", " ")}`).join(", ");
    if (v) lines.push(`   checks:   ${v}`);
  }
  if (r.brief?.assumptions.length) {
    lines.push("   assumed:");
    const clip = (t: string) => (t.length > 150 ? `${t.slice(0, 147)}…` : t);
    for (const a of r.brief.assumptions.slice(0, 5)) lines.push(`     - [${a.impact}] ${clip(a.text)}`);
    if (r.brief.assumptions.length > 5) lines.push(`     … ${r.brief.assumptions.length - 5} more in artifacts/task_brief.json`);
  }
  for (const q of r.questions ?? []) {
    lines.push(`   Q ${q.id}: ${q.question}`);
    for (const o of q.options) lines.push(`      - ${o.label}: ${o.tradeoffs}${q.recommendedOptionId === o.id ? " (recommended)" : ""}`);
  }
  lines.push(`   workspace: ${r.workspaceDir}`);
  lines.push(`   run log:   ${r.runDir}`);
  if (r.learning) {
    const l = r.learning;
    const learned = l.curator ? `${l.curator.added.length} new, ${l.curator.confirmed.length} confirmed` : "none new";
    lines.push(`   lessons:   ${l.used.length} used from earlier runs; ${learned}${l.observed.added ? `; ${l.observed.added} measured fact(s) recorded` : ""}   (factory lessons)`);
  }
  lines.push(`   usage:     ${r.usage.agentCalls} agent calls, ${r.usage.inputTokens} in / ${r.usage.outputTokens} out tokens, ${(r.durationMs / 1000).toFixed(0)}s`);
  return lines.join("\n");
}
