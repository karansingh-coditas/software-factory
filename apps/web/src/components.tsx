import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
} from "@coditas-ai/sunset-ui";
import { api, type StreamEvent } from "./api.ts";

// ── Status ──────────────────────────────────────────────────────────────────

type Tone = "info" | "warning" | "violet" | "success" | "destructive" | "secondary";

const STATUS: Record<string, { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "info" },
  needs_input: { label: "Needs input", tone: "warning" },
  escalated: { label: "Escalated", tone: "warning" },
  awaiting_approval: { label: "Awaiting approval", tone: "violet" },
  committed: { label: "Committed", tone: "success" },
  pushed: { label: "Pushed", tone: "success" },
  validation_failed: { label: "Checks failing", tone: "destructive" },
  no_changes: { label: "No changes", tone: "secondary" },
  blocked_by_hygiene: { label: "Blocked", tone: "destructive" },
  cancelled: { label: "Cancelled", tone: "secondary" },
  failed: { label: "Failed", tone: "destructive" },
};

export function StatusPill({ status, stage }: { status: string; stage?: string | undefined }) {
  const s = STATUS[status] ?? { label: status, tone: "secondary" as const };
  return (
    <Badge variant={s.tone} dot={status === "running"}>
      {s.label}
      {status === "running" && stage ? ` · ${STAGES.find((x) => x.id === stage)?.label ?? stage}` : ""}
    </Badge>
  );
}

// ── Shared bits ─────────────────────────────────────────────────────────────

/** An error message in the page. */
export function ErrorAlert({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

type ConfirmOptions = { title: string; description: string; action: string; destructive?: boolean };

/** A confirmation dialog in place of window.confirm: `await confirm({...})` resolves true when confirmed. */
export function useConfirm(): [(o: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<ConfirmOptions & { resolve: (ok: boolean) => void }>();
  const confirm = useCallback((o: ConfirmOptions) => new Promise<boolean>((resolve) => setPending({ ...o, resolve })), []);
  const close = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(undefined);
  };
  const dialog = (
    <AlertDialog open={!!pending} onOpenChange={(open) => { if (!open) close(false); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending?.title}</AlertDialogTitle>
          <AlertDialogDescription>{pending?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant={pending?.destructive ? "destructive" : "default"} onClick={() => close(true)}>
            {pending?.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  return [confirm, dialog];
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
  { id: "replan", label: "Re-plan" },
  { id: "implement", label: "Implement" },
  { id: "validate", label: "Validate" },
  { id: "analyze_failure", label: "Diagnose" },
  { id: "review", label: "Review" },
  { id: "correct", label: "Correct" },
  { id: "hygiene", label: "Hygiene" },
  { id: "commit", label: "Commit plan" },
  { id: "learn", label: "Learn" },
] as const;

const OPTIONAL = new Set(["bootstrap", "explore", "plan", "replan", "analyze_failure", "correct", "learn"]);

/** The phase each event belongs to: the innermost stage still open when it was emitted ("" before any). */
export function phasesOf(events: StreamEvent[]): string[] {
  const open: string[] = [];
  return events.map((e) => {
    if (e.type === "stage") {
      const id = String(e.stage);
      if (e.status === "start") {
        open.push(id);
        return id;
      }
      const i = open.lastIndexOf(id);
      if (i >= 0) open.splice(i, 1);
      return id;
    }
    return open.at(-1) ?? "";
  });
}

export const stageLabel = (id: string) => STAGES.find((s) => s.id === id)?.label ?? id;

export function Timeline({ events, finished, selected, onSelect }: { events: StreamEvent[]; finished: boolean; selected?: string | undefined; onSelect?: (id: string | undefined) => void }) {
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
      {steps.map((s) => {
        const reached = s.status !== "pending";
        return (
          <button
            key={s.id}
            type="button"
            className={`step ${reached ? s.status : ""} ${selected === s.id ? "selected" : ""}`}
            title={reached ? `${s.status}: click to see only this phase's logs` : "not reached yet"}
            disabled={!reached || !onSelect}
            aria-pressed={selected === s.id}
            onClick={() => onSelect?.(selected === s.id ? undefined : s.id)}
          >
            {s.status === "done" ? "✓" : s.status === "failed" ? "✕" : s.status === "active" ? "●" : "○"} {s.label}
            {s.starts > 1 ? <span className="count">×{s.starts}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

// ── Activity log ────────────────────────────────────────────────────────────

type Line = { cls: string; text: string; /** Log file with the full output (checks). */ log?: string; /** Long text shown in full below the line. */ body?: string };

const logName = (label: unknown, id: string) => `${String(label)}-${id.replace(/[^\w.-]+/g, "_")}.log`;
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function describe(e: StreamEvent, detailed: boolean): Line | undefined {
  switch (e.type) {
    case "stage":
      return { cls: `stage ${e.status === "failed" ? "fail" : e.status === "done" ? "ok" : ""}`, text: `${e.status === "start" ? "▶" : e.status === "done" ? "✓" : "✕"} ${stageLabel(String(e.stage))}${e.detail ? ` — ${String(e.detail)}` : ""}` };
    case "info":
      return { cls: "", text: `  · ${String(e.message)}` };
    case "warn":
      return { cls: "warn", text: `  ⚠ ${String(e.message)}` };
    case "check": {
      const r = e.result as { id?: string; kind: string; command: string; ok: boolean; durationMs: number };
      const id = r.id ?? r.kind;
      return { cls: r.ok ? "ok" : "fail", text: `  ${r.ok ? "✓" : "✗"} [${String(e.label)}] ${id}: ${r.command} (${(r.durationMs / 1000).toFixed(1)}s)`, log: logName(e.label, id) };
    }
    case "rate_limited":
      return { cls: "warn", text: `  ⏳ ${String(e.role)} rate limited — waiting ${Math.round(Number(e.waitMs) / 1000)}s` };
    case "finding": {
      const f = e.finding as { severity: string; concern: string; file?: string; problem: string };
      return { cls: f.severity === "blocking" ? "fail" : f.severity === "major" ? "warn" : "", text: `    [${f.severity}/${f.concern}] ${f.file ? `${f.file}: ` : ""}${f.problem}` };
    }
    case "agent": {
      const a = e.event as {
        type: string; role: string; toolName?: string; args?: Record<string, unknown>; isError?: boolean; error?: string; text?: string; attempt?: number;
        stopReason?: string; contextTokens?: number; outputTokens?: number; contextWindow?: number; event?: { toolName: string; reason: string };
      };
      if (a.type === "tool_start" && a.toolName !== "submit_result") {
        const arg = a.args?.path ?? a.args?.pattern ?? a.args?.kind ?? a.args?.command ?? "";
        return { cls: "tool", text: `    ${a.role} → ${a.toolName}${arg ? ` ${String(arg)}` : ""}` };
      }
      if (a.type === "guard") return { cls: "warn", text: `    ${a.role} ⚠️ blocked ${a.event?.toolName}: ${a.event?.reason}` };
      if (!detailed) return undefined;
      if (a.type === "tool_start") return { cls: "tool", text: `    ${a.role} → submit_result` };
      if (a.type === "tool_end" && a.isError) {
        const err = a.error ?? "";
        return { cls: "fail", text: `    ${a.role} ✗ ${a.toolName} failed${err ? `: ${err.split("\n")[0]}` : ""}`, ...(err.includes("\n") ? { body: err } : {}) };
      }
      if (a.type === "assistant_text") {
        const text = String(a.text ?? "").trim();
        return { cls: "say", text: `    ${a.role} says: ${text.split("\n")[0]!.slice(0, 200)}`, ...(text.length > 200 || text.includes("\n") ? { body: text } : {}) };
      }
      if (a.type === "steered") return { cls: "change", text: `    ${a.role} received the change request` };
      if (a.type === "reask") return { cls: "warn", text: `    ${a.role} did not submit a result, asked again (attempt ${a.attempt})` };
      if (a.type === "turn") {
        const used = a.contextTokens ?? 0;
        const win = a.contextWindow ?? 0;
        const pct = win ? Math.round((used / win) * 100) : 0;
        const fill = win ? ` (context ${k(used)} / ${k(win)} tokens, ${pct}%)` : "";
        if (a.stopReason === "length") return { cls: "fail", text: `    ${a.role} reply cut off at the token limit${fill}: the model ran out of room before finishing` };
        if (a.stopReason === "error") return { cls: "fail", text: `    ${a.role} reply failed with a provider error${fill}` };
        if (pct >= 85) return { cls: "warn", text: `    ${a.role} context almost full${fill}` };
        return undefined;
      }
      return undefined;
    }
    case "question": {
      const q = e.question as { id: string; question: string; role: string; answer?: { text: string; outcome: string } };
      const action = String(e.action);
      const text = action === "asked" ? `${q.role} asked ${q.id} (not waiting): ${q.question}` : action === "answered" ? `${q.id} answered: ${q.answer?.text ?? ""}${q.answer?.outcome === "sent_as_change" ? " (sent to the run as a change)" : ""}` : `${q.id} closed: the recommended option stands`;
      return { cls: "change", text: `  ❓ ${text}` };
    }
    case "report": {
      const r = e.report as { text: string; final?: boolean };
      return { cls: "change", text: `  📋 ${r.final ? "final status report" : "status report"} (see the Status tab): ${r.text.split("\n").slice(1, 3).join(" · ")}` };
    }
    case "change": {
      const c = e.change as { id: string; text: string; mode: string };
      const icon: Record<string, string> = { received: "✉", steering: "↪", interrupting: "⏸", delivered: "✓", applied: "✓", rejected: "✕" };
      const action = String(e.action);
      const head = action === "received" ? `change ${c.id}${c.mode === "interrupt" ? " (interrupt)" : ""} received: ${c.text.split("\n")[0]!.slice(0, 160)}` : `change ${c.id} ${action}`;
      return { cls: action === "rejected" ? "fail" : "change", text: `  ${icon[action] ?? "·"} ${head}${e.detail ? ` — ${String(e.detail)}` : ""}` };
    }
    case "run_end":
      return { cls: "stage", text: `■ Run ended: ${String(e.status)}${e.error ? ` — ${String(e.error)}` : ""}` };
    default:
      return undefined;
  }
}

function LogOutput({ runId, name }: { runId: string; name: string }) {
  const [text, setText] = useState<string>();
  useEffect(() => {
    let live = true;
    api.log(runId, name).then(
      (t) => live && setText(t || "(empty)"),
      (err: Error) => live && setText(`(no output available: ${err.message})`),
    );
    return () => {
      live = false;
    };
  }, [runId, name]);
  return <pre className="log-body">{text ?? "Loading…"}</pre>;
}

/**
 * The run's activity. With `phase`, only that phase's events, in detail: the agents' messages, cut-off
 * replies and context fill, failed tool calls, re-asks, and each check's full output on click.
 */
export function ActivityLog({ events, showTools, phase, runId }: { events: StreamEvent[]; showTools: boolean; phase?: string | undefined; runId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const detailed = !!phase;
  const lines = useMemo(() => {
    const phases = phase ? phasesOf(events) : [];
    // A tool call the guard refused also ends as a failed tool call with the same reason: show it once.
    const guardReasons = new Set<string>();
    const repeatsGuard = (e: StreamEvent) => {
      const a = e.type === "agent" ? (e.event as { type: string; role: string; reason?: string; error?: string; event?: { reason: string } }) : undefined;
      if (a?.type === "guard" && a.event) guardReasons.add(`${a.role}:${a.event.reason}`);
      return a?.type === "tool_end" && !!a.error && guardReasons.has(`${a.role}:${a.error}`);
    };
    return events
      .map((e, i) => ({ e, i, d: repeatsGuard(e) || (phase && phases[i] !== phase) ? undefined : describe(e, detailed) }))
      .filter((x) => x.d && (detailed || showTools || x.d.cls !== "tool"));
  }, [events, showTools, phase, detailed]);
  useEffect(() => setOpen(new Set()), [phase]);
  useEffect(() => {
    const el = ref.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  if (!lines.length) return <div className="muted">{phase ? "No activity recorded for this phase." : "No activity yet."}</div>;
  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  return (
    <div className={`log ${detailed ? "detailed" : ""}`} ref={ref}>
      {lines.map(({ e, i, d }) => {
        const expandable = detailed && ((d!.log && runId) || d!.body);
        return (
          <div key={i} className={d!.cls}>
            <span className="t">{new Date(e.at).toLocaleTimeString()}</span>
            {d!.text}
            {expandable ? (
              <span className="log-toggle">
                <Button variant="link" size="xsmall" onClick={() => toggle(i)}>
                  {open.has(i) ? "hide" : d!.log ? "output" : "more"}
                </Button>
              </span>
            ) : null}
            {expandable && open.has(i) ? d!.log && runId ? <LogOutput runId={runId} name={d!.log} /> : <pre className="log-body">{d!.body}</pre> : null}
          </div>
        );
      })}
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
    <div className="diff-list">
      {files.map((f) => (
        <div className="diff" key={f.path}>
          <div className="diff-file">
            <span>{f.path}</span>
            <span>
              <span className="diff-add">+{f.add}</span> <span className="diff-del">-{f.del}</span>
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
