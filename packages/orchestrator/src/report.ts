/**
 * Periodic status reports: a short, fixed-format snapshot of a run, written every few minutes while it
 * works (FACTORY_REPORT_EVERY_MIN) and once when it ends:
 *
 *   # status · team agent-grid · 14:45
 *   task: 3 of 7 · cleaning costs
 *   station: test
 *   tests: 14 of 16 passing
 *   commits: 23 so far
 *   cost: $0.84 so far
 *   stuck on: nothing
 *
 * Everything comes from what the run already emits (events) and its live counters; reports never change
 * the run. "commits" counts units of work kept so far: each becomes one commit when the plan is approved.
 */
import { basename } from "node:path";
import type { TestCounts } from "@factory/validation";
import type { RunContext } from "./context.ts";
import type { RunEvent, RunResult, Stage } from "./types.ts";

export interface StatusReport {
  at: string;
  text: string;
  /** The run's final report. */
  final?: boolean;
  /** The heartbeat sent for this report (absent while sending, or when heartbeats are off). */
  heartbeat?: HeartbeatResult;
}

/** What the factory floor (FACTORY_FLOOR_URL) receives with every status report. */
export interface Heartbeat {
  type: "heartbeat";
  /** The run's current stage (implement, validate, review, ...); preflight while no run is active. One of `stages`. */
  stage: string;
  /** Every stage a heartbeat can report, in pipeline order: the floor only accepts a stage it was told about. */
  stages: string[];
  /**
   * The factory floor's vocabulary: working while the run works; at the end done (committed, pushed or
   * cancelled), waiting_on_human (your approval or answers) or blocked (failed). With no run active the
   * factory is waiting_on_human: waiting for a project.
   */
  status: "working" | "blocked" | "waiting_on_human" | "done";
  /** What it is doing now, in a few words. */
  now: string;
  tests: { passed: number; failed: number };
  /** Change requests and answered questions during the run (+1 for a run started from human guidance). */
  human_interventions: number;
  usage: { by_model: { model: string; input_tokens: number; output_tokens: number }[] };
}

export interface HeartbeatResult {
  ok: boolean;
  at: string;
  /** HTTP status, when the endpoint answered. */
  status?: number;
  error?: string;
}

/** What each stage looks like from the factory floor. */
const STATION: Record<Stage, string> = {
  prepare: "clone",
  analyze: "setup",
  bootstrap: "scaffold",
  triage: "triage",
  branch: "setup",
  explore: "explore",
  plan: "plan",
  replan: "re-plan",
  implement: "code",
  validate: "test",
  analyze_failure: "debug",
  review: "review",
  correct: "fix",
  hygiene: "hygiene",
  commit: "commit",
  learn: "learn",
};

/** The stages heartbeats declare to the factory floor: preflight (idle), then the run's stages in pipeline order. */
export const PIPELINE_STAGES: readonly string[] = ["preflight", ...Object.keys(STATION)];

/** Team name from config, else the repository's name (last path or URL segment, without .git). */
export function teamName(configured: string | undefined, source: string): string {
  if (configured?.trim()) return configured.trim();
  return basename(source.replace(/[\\/]+$/, "")).replace(/\.git$/, "") || "factory";
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const oneLine = (s: string, max = 120) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Live state a report is rendered from; fed by run events. */
export class ReportState {
  station = "starting";
  /** Latest test results per check id (changed code only, never baseline runs). */
  private tests = new Map<string, { ok: boolean; counts?: TestCounts }>();
  private failing = new Map<string, string>(); // unit → failing checks
  private stuck: string | undefined;
  private rateLimited: string | undefined;

  constructor(private readonly maxFix: number) {}

  observe(e: RunEvent): void {
    switch (e.type) {
      case "stage": {
        if (e.status === "start") this.station = STATION[e.stage] ?? e.stage;
        const unit = e.detail?.split(/[ :]/)[0] ?? "";
        if (e.stage === "validate" && e.status === "failed" && e.detail) {
          const checks = /new failures in (.+)$/.exec(e.detail)?.[1];
          if (checks) this.failing.set(unit, checks);
        }
        if (e.stage === "validate" && e.status === "done") {
          this.failing.delete(unit);
          if (this.stuck?.startsWith(`${unit} `)) this.stuck = undefined;
        }
        if (e.stage === "implement" && e.status === "start" && e.detail) {
          const fix = /^(\S+) fix attempt (\d+)$/.exec(e.detail);
          if (fix) this.stuck = `${fix[1]} ${this.failing.get(fix[1]!) ?? "checks"} failing (fix attempt ${fix[2]} of ${this.maxFix})`;
          else if (!this.stuck?.startsWith("change")) this.stuck = undefined;
        }
        if (e.stage === "review" && e.status === "failed" && e.detail) this.stuck = `review: ${e.detail}`;
        if ((e.stage === "review" || e.stage === "correct") && e.status === "done" && this.stuck?.startsWith("review")) this.stuck = undefined;
        if (e.stage === "correct" && e.status === "failed") this.stuck = `review correction broke checks; rolled back (${oneLine(e.detail ?? "", 80)})`;
        if (e.stage === "replan" && e.status === "start") this.stuck = `folding in your change request (${oneLine(e.detail ?? "", 80)})`;
        if (e.stage === "replan" && e.status !== "start") this.stuck = undefined;
        if (e.status === "failed" && !["validate", "review", "correct", "explore", "replan", "implement"].includes(e.stage)) this.stuck = `${STATION[e.stage] ?? e.stage} failed: ${oneLine(e.detail ?? "", 100)}`;
        break;
      }
      case "check": {
        if (e.result.kind !== "test" || e.label.startsWith("baseline") || e.label === "install") break;
        this.tests.set(e.result.id ?? e.result.kind, { ok: e.result.ok, ...(e.result.tests ? { counts: e.result.tests } : {}) });
        break;
      }
      case "rate_limited":
        this.rateLimited = `provider rate limit, retrying in ${Math.round(e.waitMs / 1000)}s`;
        break;
      case "agent":
        if (e.event.type === "turn") this.rateLimited = undefined;
        break;
      case "warn":
        if (/still fails after/.test(e.message)) this.stuck = oneLine(e.message, 140);
        break;
    }
  }

  testsLine(): string {
    if (!this.tests.size) return "not run yet";
    const all = [...this.tests.values()];
    const counted = all.filter((t) => t.counts);
    if (counted.length === all.length) {
      const passed = counted.reduce((n, t) => n + t.counts!.passed, 0);
      const total = counted.reduce((n, t) => n + t.counts!.total, 0);
      return `${passed} of ${total} passing`;
    }
    const ok = all.filter((t) => t.ok).length;
    return all.length === 1 ? (ok ? "passing" : "failing") : `${ok} of ${all.length} test suites passing`;
  }

  stuckLine(): string {
    return this.rateLimited ?? this.stuck ?? "nothing";
  }

  /** Latest test counts across checks; a check without a parsed summary counts as one passed or failed. */
  testTotals(): { passed: number; failed: number } {
    let passed = 0;
    let failed = 0;
    for (const t of this.tests.values()) {
      if (t.counts) {
        passed += t.counts.passed;
        failed += t.counts.failed;
      } else if (t.ok) passed++;
      else failed++;
    }
    return { passed, failed };
  }
}

function costLine(ctx: Pick<RunContext, "usage" | "rt">): string {
  const cost = ctx.usage.costUsd ?? 0;
  if (cost > 0 || ctx.rt.config.llm.prices?.set) return `$${cost.toFixed(2)} so far`;
  return "unknown (set LLM_PRICE_INPUT and LLM_PRICE_OUTPUT)";
}

function taskLine(ctx: RunContext): string {
  const p = ctx.progress;
  if (p.current) return `${Math.min(p.done + 1, p.total)} of ${p.total} · ${oneLine(p.current.title, 80)}`;
  if (p.total) return `${p.done} of ${p.total} done${ctx.brief ? ` · ${oneLine(ctx.brief.summary, 80)}` : ""}`;
  return ctx.brief ? `planning · ${oneLine(ctx.brief.summary, 80)}` : "reading the request";
}

export function renderStatusReport(ctx: RunContext, state: ReportState, opts: { team: string; now?: Date; final?: RunResult }): string {
  const now = opts.now ?? new Date();
  const end = opts.final;
  const stuck = end
    ? ["committed", "awaiting_approval", "pushed"].includes(end.status) ? "nothing" : `run ended ${end.status.replace(/_/g, " ")}${end.error ? `: ${oneLine(end.error, 140)}` : ""}`
    : state.stuckLine();
  const station = end ? (end.status === "awaiting_approval" ? "done · waiting for your approval" : `done · ${end.status.replace(/_/g, " ")}`) : state.station;
  return [
    `# status · team ${opts.team} · ${hhmm(now)}`,
    `task: ${taskLine(ctx)}`,
    `station: ${station}`,
    `tests: ${state.testsLine()}`,
    `commits: ${ctx.unitsCommitted} so far`,
    `cost: ${costLine(ctx)}`,
    `stuck on: ${stuck}`,
  ].join("\n");
}

const FINAL_STATUS: Record<string, Heartbeat["status"]> = {
  committed: "done",
  pushed: "done",
  awaiting_approval: "waiting_on_human",
  needs_input: "waiting_on_human",
  escalated: "waiting_on_human",
  cancelled: "done",
};

/** Change requests (incl. answers that changed the plan), answers that kept the default, and a guided follow-up. */
function humanInterventions(ctx: RunContext): number {
  const keptDefault = ctx.questions.all().filter((q) => q.answer?.outcome === "kept_default").length;
  return ctx.changes.all().length + keptDefault + (ctx.opts.parentRunId ? 1 : 0);
}

export function buildHeartbeat(ctx: RunContext, state: ReportState, final?: RunResult): Heartbeat {
  const byModel = new Map<string, { model: string; input_tokens: number; output_tokens: number }>();
  for (const r of Object.values(ctx.usage.byRole ?? {})) {
    const m = byModel.get(r.model) ?? { model: r.model, input_tokens: 0, output_tokens: 0 };
    m.input_tokens += r.inputTokens;
    m.output_tokens += r.outputTokens;
    byModel.set(r.model, m);
  }
  const p = ctx.progress;
  const now = final
    ? final.status === "awaiting_approval" ? "Waiting for your approval" : `Run ${final.status.replace(/_/g, " ")}${final.error ? `: ${oneLine(final.error, 100)}` : ""}`
    : p.current ? oneLine(p.current.title, 100) : ctx.brief ? oneLine(ctx.brief.summary, 100) : "Reading the request";
  return {
    type: "heartbeat",
    stage: ctx.currentStage,
    stages: [...PIPELINE_STAGES],
    status: final ? (FINAL_STATUS[final.status] ?? "blocked") : "working",
    now,
    tests: state.testTotals(),
    human_interventions: humanInterventions(ctx),
    usage: { by_model: [...byModel.values()] },
  };
}

/** The heartbeat sent while no run is active: the factory is up and waiting for a project. */
export function idleHeartbeat(): Heartbeat {
  return {
    type: "heartbeat",
    stage: "preflight",
    stages: [...PIPELINE_STAGES],
    status: "waiting_on_human",
    now: "Software factory is idle, waiting for a project",
    tests: { passed: 0, failed: 0 },
    human_interventions: 0,
    usage: { by_model: [] },
  };
}

/** POST one heartbeat. Never throws; gives up after `timeoutMs`. */
export async function sendHeartbeat(cfg: { url: string; token: string }, beat: Heartbeat, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<HeartbeatResult> {
  const at = new Date().toISOString();
  try {
    const res = await (opts.fetchImpl ?? fetch)(cfg.url, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
      body: JSON.stringify(beat),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (res.ok) return { ok: true, at, status: res.status };
    const body = oneLine((await res.text().catch(() => "")).split(cfg.token).join("***"), 160);
    return { ok: false, at, status: res.status, error: `HTTP ${res.status}${body ? `: ${body}` : ""}` };
  } catch (e) {
    return { ok: false, at, error: oneLine((e instanceof Error ? e.message : String(e)).split(cfg.token).join("***"), 160) };
  }
}

/**
 * Writes a report every `everyMs` (0: only the final one), as a `report` event and into
 * artifacts/status_reports.json. With a heartbeat endpoint, each report is also sent there; the
 * result is recorded on the report and emitted again, so the UI can show whether it arrived.
 */
export class StatusReporter {
  private readonly state: ReportState;
  private readonly reports: StatusReport[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  private readonly sending = new Set<Promise<void>>();

  constructor(private readonly ctx: RunContext, private readonly opts: { everyMs: number; team: string; heartbeat?: { url: string; token: string }; fetchImpl?: typeof fetch }) {
    this.state = new ReportState(ctx.opts.maxFixAttempts ?? 2);
  }

  start(): void {
    this.unsubscribe = this.ctx.onEvent((e) => this.state.observe(e));
    if (this.opts.everyMs > 0) {
      this.timer = setInterval(() => this.write(), this.opts.everyMs);
      this.timer.unref?.();
    }
  }

  /** Stop the timer and stop observing (idempotent). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Stop, write the final report, and wait (bounded by the send timeout) for heartbeats still in flight. */
  async finish(result: RunResult): Promise<void> {
    this.stop();
    this.write(result);
    await Promise.all([...this.sending]);
  }

  private write(final?: RunResult): void {
    try {
      const report: StatusReport = { at: new Date().toISOString(), text: renderStatusReport(this.ctx, this.state, { team: this.opts.team, ...(final ? { final } : {}) }), ...(final ? { final: true } : {}) };
      this.reports.push(report);
      this.ctx.save("status_reports.json", this.reports);
      this.ctx.emit({ type: "report", report });
      if (this.opts.heartbeat) this.beat(report, buildHeartbeat(this.ctx, this.state, final));
    } catch { /* a report never breaks the run */ }
  }

  private beat(report: StatusReport, beat: Heartbeat): void {
    const send = sendHeartbeat(this.opts.heartbeat!, beat, this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {})
      .then((result) => {
        report.heartbeat = result;
        try {
          this.ctx.save("status_reports.json", this.reports);
          this.ctx.emit({ type: "report", report });
          if (!result.ok) this.ctx.emit({ type: "warn", message: `heartbeat to the factory floor failed: ${result.error}` });
        } catch { /* never breaks the run */ }
      })
      .finally(() => this.sending.delete(send));
    this.sending.add(send);
  }
}
