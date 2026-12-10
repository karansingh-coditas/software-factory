import { useEffect, useMemo, useRef } from "react";
import type { StreamEvent } from "./api.ts";

// ── Status ──────────────────────────────────────────────────────────────────

const STATUS: Record<string, { label: string; tone: string }> = {
  running: { label: "Running", tone: "running" },
  needs_input: { label: "Needs input", tone: "warn" },
  escalated: { label: "Escalated", tone: "warn" },
  awaiting_approval: { label: "Awaiting approval", tone: "accent" },
  committed: { label: "Committed", tone: "ok" },
  pushed: { label: "Pushed", tone: "ok" },
  validation_failed: { label: "Checks failing", tone: "bad" },
  no_changes: { label: "No changes", tone: "" },
  blocked_by_hygiene: { label: "Blocked", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "" },
  failed: { label: "Failed", tone: "bad" },
};

export function StatusPill({ status, stage }: { status: string; stage?: string | undefined }) {
  const s = STATUS[status] ?? { label: status, tone: "" };
  return (
    <span className={`pill ${s.tone}`}>
      <span className="dot" />
      {s.label}
      {status === "running" && stage ? ` · ${STAGES.find((x) => x.id === stage)?.label ?? stage}` : ""}
    </span>
  );
}

// ── Timeline ────────────────────────────────────────────────────────────────

export const STAGES = [
  { id: "prepare", label: "Clone" },
  { id: "analyze", label: "Analyze" },
  { id: "bootstrap", label: "New project" },
  { id: "triage", label: "Triage" },
  { id: "branch", label: "Branch" },
  { id: "explore", label: "Explore" },
  { id: "plan", label: "Plan" },
  { id: "implement", label: "Implement" },
  { id: "validate", label: "Validate" },
  { id: "analyze_failure", label: "Diagnose" },
  { id: "review", label: "Review" },
  { id: "correct", label: "Correct" },
  { id: "hygiene", label: "Hygiene" },
  { id: "commit", label: "Commit plan" },
  { id: "learn", label: "Learn" },
] as const;

const OPTIONAL = new Set(["bootstrap", "explore", "plan", "analyze_failure", "correct", "learn"]);

export function Timeline({ events, finished }: { events: StreamEvent[]; finished: boolean }) {
  const steps = useMemo(() => {
    const state = new Map<string, { status: string; starts: number }>();
    for (const e of events) {
      if (e.type !== "stage") continue;
      const id = String(e.stage);
      const cur = state.get(id) ?? { status: "pending", starts: 0 };
      if (e.status === "start") state.set(id, { status: "active", starts: cur.starts + 1 });
      else state.set(id, { ...cur, status: e.status === "done" ? "done" : "failed" });
    }
    return STAGES.filter((s) => !OPTIONAL.has(s.id) || state.has(s.id)).map((s) => {
      const st = state.get(s.id) ?? { status: "pending", starts: 0 };
      // A stage left "active" when the run ended did not complete.
      const status = finished && st.status === "active" ? "failed" : st.status;
      return { ...s, status, starts: st.starts };
    });
  }, [events, finished]);
  return (
    <div className="timeline" aria-label="Run progress">
      {steps.map((s) => (
        <span key={s.id} className={`step ${s.status === "pending" ? "" : s.status}`} title={s.status}>
          {s.status === "done" ? "✓" : s.status === "failed" ? "✕" : s.status === "active" ? "●" : "○"} {s.label}
          {s.starts > 1 ? <span className="count">×{s.starts}</span> : null}
        </span>
      ))}
    </div>
  );
}

// ── Activity log ────────────────────────────────────────────────────────────

function describe(e: StreamEvent): { cls: string; text: string } | undefined {
  const label = (id: unknown) => STAGES.find((s) => s.id === id)?.label ?? String(id);
  switch (e.type) {
    case "stage":
      return { cls: `stage ${e.status === "failed" ? "fail" : e.status === "done" ? "ok" : ""}`, text: `${e.status === "start" ? "▶" : e.status === "done" ? "✓" : "✕"} ${label(e.stage)}${e.detail ? ` — ${String(e.detail)}` : ""}` };
    case "info":
      return { cls: "", text: `  · ${String(e.message)}` };
    case "warn":
      return { cls: "warn", text: `  ⚠ ${String(e.message)}` };
    case "check": {
      const r = e.result as { id?: string; kind: string; command: string; ok: boolean; durationMs: number };
      return { cls: r.ok ? "ok" : "fail", text: `  ${r.ok ? "✓" : "✗"} [${String(e.label)}] ${r.id ?? r.kind}: ${r.command} (${(r.durationMs / 1000).toFixed(1)}s)` };
    }
    case "rate_limited":
      return { cls: "warn", text: `  ⏳ ${String(e.role)} rate limited — waiting ${Math.round(Number(e.waitMs) / 1000)}s` };
    case "finding": {
      const f = e.finding as { severity: string; concern: string; file?: string; problem: string };
      return { cls: f.severity === "blocking" ? "fail" : f.severity === "major" ? "warn" : "", text: `    [${f.severity}/${f.concern}] ${f.file ? `${f.file}: ` : ""}${f.problem}` };
    }
    case "agent": {
      const a = e.event as { type: string; role: string; toolName?: string; args?: Record<string, unknown>; event?: { toolName: string; reason: string } };
      if (a.type === "tool_start" && a.toolName !== "submit_result") {
        const arg = a.args?.path ?? a.args?.pattern ?? a.args?.kind ?? "";
        return { cls: "tool", text: `    ${a.role} → ${a.toolName}${arg ? ` ${String(arg)}` : ""}` };
      }
      if (a.type === "guard") return { cls: "warn", text: `    ${a.role} ⛔ blocked ${a.event?.toolName}: ${a.event?.reason}` };
      return undefined;
    }
    case "run_end":
      return { cls: "stage", text: `■ Run ended: ${String(e.status)}${e.error ? ` — ${String(e.error)}` : ""}` };
    default:
      return undefined;
  }
}

export function ActivityLog({ events, showTools }: { events: StreamEvent[]; showTools: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => events.map((e) => ({ e, d: describe(e) })).filter((x) => x.d && (showTools || x.d.cls !== "tool")), [events, showTools]);
  useEffect(() => {
    const el = ref.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  if (!lines.length) return <div className="muted">No activity yet.</div>;
  return (
    <div className="log" ref={ref}>
      {lines.map(({ e, d }, i) => (
        <div key={i} className={d!.cls}>
          <span className="t">{new Date(e.at).toLocaleTimeString()}</span>
          {d!.text}
        </div>
      ))}
    </div>
  );
}

// ── Diff ────────────────────────────────────────────────────────────────────

interface DiffFile {
  path: string;
  lines: string[];
  add: number;
  del: number;
}

function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  for (const line of text.split("\n")) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (head) {
      cur = { path: head[2]!, lines: [], add: 0, del: 0 };
      files.push(cur);
      continue;
    }
    if (!cur || /^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity|rename )/.test(line)) continue;
    if (line.startsWith("+")) cur.add++;
    else if (line.startsWith("-")) cur.del++;
    cur.lines.push(line);
  }
  return files;
}

export function DiffView({ text }: { text: string }) {
  const files = useMemo(() => parseDiff(text), [text]);
  if (!files.length) return <div className="muted">No changes.</div>;
  return (
    <div>
      {files.map((f) => (
        <div className="diff" key={f.path}>
          <div className="diff-file">
            <span>{f.path}</span>
            <span>
              <span style={{ color: "var(--ok)" }}>+{f.add}</span> <span style={{ color: "var(--bad)" }}>-{f.del}</span>
            </span>
          </div>
          <pre>
            {f.lines.map((l, i) => (
              <span key={i} className={`line ${l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}`}>
                {l || " "}
              </span>
            ))}
          </pre>
        </div>
      ))}
    </div>
  );
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
