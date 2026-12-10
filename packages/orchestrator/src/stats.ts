/**
 * Metrics (BLUEPRINT §15 P8): quality and cost per model, repository and agent role, computed from the
 * run files on disk (meta.json, artifacts/run_summary.json, state.json). No database: the runs directory
 * IS the store, so numbers always match what the runs recorded.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RoleUsage, RunMeta, RunResult, RunStatus } from "./types.ts";
import type { RunState } from "./state.ts";

export type Outcome = "delivered" | "needs_input" | "escalated" | "not_delivered" | "cancelled" | "running";

/** Reached a reviewed, validated change ready for (or past) the human's approval. */
const DELIVERED: RunStatus[] = ["awaiting_approval", "committed", "pushed"];

export function outcomeOf(status: RunStatus | undefined): Outcome {
  if (!status) return "running";
  if (DELIVERED.includes(status)) return "delivered";
  if (status === "needs_input") return "needs_input";
  if (status === "escalated") return "escalated";
  if (status === "cancelled") return "cancelled";
  return "not_delivered";
}

export interface RunRecord {
  runId: string;
  startedAt: string;
  source: string;
  repo: string;
  model: string;
  status: RunStatus | undefined;
  outcome: Outcome;
  tier?: string;
  durationMs: number;
  agentCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** All units passed on their first attempt and review fixed nothing. */
  clean: boolean;
  fixAttempts: number;
  reviewFixed: number;
  pushed: boolean;
  pullRequest?: string;
  byRole: Record<string, RoleUsage>;
}

export interface GroupStats {
  key: string;
  runs: number;
  /** Finished runs that count for rates (excludes running, cancelled and waiting-for-answers runs). */
  decided: number;
  delivered: number;
  escalated: number;
  needsInput: number;
  /** delivered / decided (null when nothing decided yet). */
  successRate: number | null;
  escalationRate: number | null;
  /** Delivered runs that needed no fix attempt and no review correction. */
  cleanRate: number | null;
  avgFixAttempts: number | null;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  medianDurationMs: number | null;
  avgAgentCalls: number | null;
  pushed: number;
  pullRequests: number;
}

export interface RoleStats extends RoleUsage {
  role: string;
  failureRate: number;
  avgInputTokens: number;
  avgOutputTokens: number;
  /** Invalid submissions + re-asks per call: how hard the role is for its model. */
  strugglePerCall: number;
}

export interface FactoryStats {
  since?: string;
  total: GroupStats;
  byModel: GroupStats[];
  byRepo: GroupStats[];
  byRole: RoleStats[];
  /** Per week (ISO week start, Monday), oldest first. */
  byWeek: GroupStats[];
  runs: RunRecord[];
}

function readJson<T>(file: string): T | undefined {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
}

export function repoLabel(source: string): string {
  return basename(source.replace(/\\/g, "/").replace(/\.git$/i, "").replace(/\/+$/, "")) || source;
}

/** Runs from before meta.json existed: start time from the run id, source from state or the clone's remote. */
function legacyMeta(runId: string, runDir: string, state: RunState | undefined): RunMeta | undefined {
  const t = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(runId);
  if (!t) return undefined;
  let source = state?.source;
  if (!source) {
    const cfg = join(runDir, "workspace", ".git", "config");
    source = existsSync(cfg) ? /\[remote "origin"\][^[]*?url = (.+)/.exec(readFileSync(cfg, "utf8"))?.[1]?.trim() : undefined;
  }
  return { runId, source: source ?? "unknown", task: "", startedAt: `${t[1]}-${t[2]}-${t[3]}T${t[4]}:${t[5]}:${t[6]}.000Z` };
}

/** Runs from before models were recorded in meta.json: the first Pi session file names the model. */
function modelFromSessions(runDir: string): string | undefined {
  const dir = join(runDir, "pi-sessions");
  if (!existsSync(dir)) return undefined;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort()) {
    try {
      const head = readFileSync(join(dir, f), "utf8").slice(0, 2000);
      const m = /"type":"model_change"[^\n]*"provider":"([^"]+)","modelId":"([^"]+)"/.exec(head);
      if (m) return m[2];
    } catch {
      /* unreadable session: try the next */
    }
  }
  return undefined;
}

export function loadRunRecords(homeDir: string): RunRecord[] {
  const dir = join(homeDir, "runs");
  if (!existsSync(dir)) return [];
  const out: RunRecord[] = [];
  for (const runId of readdirSync(dir)) {
    const runDir = join(dir, runId);
    const summary = readJson<RunResult>(join(runDir, "artifacts", "run_summary.json"));
    const state = readJson<RunState>(join(runDir, "state.json"));
    const meta = readJson<RunMeta>(join(runDir, "meta.json")) ?? legacyMeta(runId, runDir, state);
    if (!meta) continue;
    // state.json carries later transitions (approved → committed, pushed); the summary the run's own end.
    const status = (state?.status ?? summary?.status) as RunStatus | undefined;
    const units = summary?.units ?? [];
    const fixAttempts = units.reduce((n, u) => n + Math.max(0, u.attempts - 1), 0);
    const reviewFixed = summary?.review?.resolved ?? 0;
    out.push({
      runId,
      startedAt: meta.startedAt,
      source: meta.source,
      repo: repoLabel(meta.source),
      model: meta.model ?? modelFromSessions(runDir) ?? "unknown",
      status,
      outcome: outcomeOf(status),
      ...(summary?.tier ? { tier: summary.tier } : {}),
      durationMs: summary?.durationMs ?? 0,
      agentCalls: summary?.usage?.agentCalls ?? 0,
      inputTokens: summary?.usage?.inputTokens ?? 0,
      outputTokens: summary?.usage?.outputTokens ?? 0,
      clean: fixAttempts === 0 && reviewFixed === 0,
      fixAttempts,
      reviewFixed,
      pushed: status === "pushed",
      ...(state?.pullRequest?.url ? { pullRequest: state.pullRequest.url } : {}),
      byRole: summary?.usage?.byRole ?? {},
    });
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const ratio = (a: number, b: number) => (b ? a / b : null);

export function groupStats(key: string, runs: RunRecord[]): GroupStats {
  const decided = runs.filter((r) => r.outcome === "delivered" || r.outcome === "escalated" || r.outcome === "not_delivered");
  const delivered = runs.filter((r) => r.outcome === "delivered");
  const finished = runs.filter((r) => r.outcome !== "running");
  return {
    key,
    runs: runs.length,
    decided: decided.length,
    delivered: delivered.length,
    escalated: runs.filter((r) => r.outcome === "escalated").length,
    needsInput: runs.filter((r) => r.outcome === "needs_input").length,
    successRate: ratio(delivered.length, decided.length),
    escalationRate: ratio(runs.filter((r) => r.outcome === "escalated").length, decided.length),
    cleanRate: ratio(delivered.filter((r) => r.clean).length, delivered.length),
    avgFixAttempts: avg(decided.map((r) => r.fixAttempts)),
    // Cost is measured over every finished run: failed runs cost tokens too.
    avgInputTokens: avg(finished.map((r) => r.inputTokens)),
    avgOutputTokens: avg(finished.map((r) => r.outputTokens)),
    medianDurationMs: median(finished.map((r) => r.durationMs).filter((d) => d > 0)),
    avgAgentCalls: avg(finished.map((r) => r.agentCalls)),
    pushed: runs.filter((r) => r.pushed).length,
    pullRequests: runs.filter((r) => r.pullRequest).length,
  };
}

function weekStart(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

function groupBy(runs: RunRecord[], keyOf: (r: RunRecord) => string): GroupStats[] {
  const m = new Map<string, RunRecord[]>();
  for (const r of runs) m.set(keyOf(r), [...(m.get(keyOf(r)) ?? []), r]);
  return [...m.entries()].map(([k, rs]) => groupStats(k, rs));
}

export function computeStats(homeDir: string, opts: { sinceDays?: number; repo?: string; now?: Date } = {}): FactoryStats {
  const now = opts.now ?? new Date();
  const since = opts.sinceDays ? new Date(now.getTime() - opts.sinceDays * 86_400_000).toISOString() : undefined;
  const runs = loadRunRecords(homeDir).filter((r) => (!since || r.startedAt >= since) && (!opts.repo || r.repo === opts.repo || r.source === opts.repo));

  const roles = new Map<string, RoleUsage>();
  for (const r of runs) {
    for (const [role, u] of Object.entries(r.byRole)) {
      // Keyed by role AND model, so a routing change shows up as a separate row.
      const k = `${role}\u0000${u.model}`;
      const acc = roles.get(k) ?? { model: u.model, calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, invalidSubmissions: 0, reasks: 0, durationMs: 0 };
      acc.calls += u.calls;
      acc.failed += u.failed;
      acc.inputTokens += u.inputTokens;
      acc.outputTokens += u.outputTokens;
      acc.invalidSubmissions += u.invalidSubmissions;
      acc.reasks += u.reasks;
      acc.durationMs += u.durationMs;
      roles.set(k, acc);
    }
  }
  const byRole: RoleStats[] = [...roles.entries()]
    .map(([k, u]) => ({
      role: k.split("\u0000")[0]!,
      ...u,
      failureRate: u.calls ? u.failed / u.calls : 0,
      avgInputTokens: u.calls ? u.inputTokens / u.calls : 0,
      avgOutputTokens: u.calls ? u.outputTokens / u.calls : 0,
      strugglePerCall: u.calls ? (u.invalidSubmissions + u.reasks) / u.calls : 0,
    }))
    .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));

  return {
    ...(since ? { since } : {}),
    total: groupStats("all", runs),
    byModel: groupBy(runs, (r) => r.model).sort((a, b) => b.runs - a.runs),
    byRepo: groupBy(runs, (r) => r.repo).sort((a, b) => b.runs - a.runs),
    byRole,
    byWeek: groupBy(runs, (r) => weekStart(r.startedAt)).sort((a, b) => a.key.localeCompare(b.key)),
    runs,
  };
}
