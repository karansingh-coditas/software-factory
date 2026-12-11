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

/**
 * Writes a report every `everyMs` (0: only the final one), as a `report` event and into
 * artifacts/status_reports.json.
 */
export class StatusReporter {
  private readonly state: ReportState;
  private readonly reports: StatusReport[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly ctx: RunContext, private readonly opts: { everyMs: number; team: string }) {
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

  /** Stop and write the final report. */
  finish(result: RunResult): void {
    this.stop();
    this.write(result);
  }

  private write(final?: RunResult): void {
    try {
      const report: StatusReport = { at: new Date().toISOString(), text: renderStatusReport(this.ctx, this.state, { team: this.opts.team, ...(final ? { final } : {}) }), ...(final ? { final: true } : {}) };
      this.reports.push(report);
      this.ctx.save("status_reports.json", this.reports);
      this.ctx.emit({ type: "report", report });
    } catch { /* a report never breaks the run */ }
  }
}
