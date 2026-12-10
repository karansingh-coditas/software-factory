/** `factory stats`: quality and cost per model, repository and agent role (P8). */
import type { FactoryConfig } from "@factory/config";
import { computeStats, type GroupStats } from "@factory/orchestrator";

const pct = (x: number | null) => (x === null ? "  -" : `${Math.round(x * 100)}%`.padStart(4));
const k = (x: number | null) => (x === null ? "-" : x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(Math.round(x)));
const dur = (ms: number | null) => (ms === null ? "-" : ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${Math.round(ms / 1000)}s`);

function table(title: string, rows: GroupStats[], keyWidth = 28): string {
  if (!rows.length) return "";
  const head = `${title.padEnd(keyWidth)} runs  delivered  escalated  clean  fixes/run  tokens in/out/run  median time  pushed  PRs`;
  const lines = rows.map((g) =>
    [
      g.key.slice(0, keyWidth - 1).padEnd(keyWidth),
      String(g.runs).padStart(4),
      `${pct(g.successRate)} (${g.delivered}/${g.decided})`.padStart(11),
      pct(g.escalationRate).padStart(10),
      pct(g.cleanRate).padStart(6),
      (g.avgFixAttempts === null ? "-" : g.avgFixAttempts.toFixed(2)).padStart(10),
      `${k(g.avgInputTokens)} / ${k(g.avgOutputTokens)}`.padStart(18),
      dur(g.medianDurationMs).padStart(12),
      String(g.pushed).padStart(7),
      String(g.pullRequests).padStart(4),
    ].join(" "),
  );
  return [head, ...lines].join("\n");
}

export function cmdStats(config: FactoryConfig, opts: { sinceDays?: number; repo?: string; json?: boolean }): number {
  const s = computeStats(config.homeDir, { ...(opts.sinceDays ? { sinceDays: opts.sinceDays } : {}), ...(opts.repo ? { repo: opts.repo } : {}) });
  if (opts.json) {
    console.log(JSON.stringify({ ...s, runs: undefined }, null, 2));
    return 0;
  }
  if (!s.total.runs) {
    console.log("No runs yet.");
    return 0;
  }
  console.log(`Factory metrics${s.since ? ` since ${s.since.slice(0, 10)}` : ""}${opts.repo ? ` for ${opts.repo}` : ""}  (${s.total.runs} runs)\n`);
  console.log("delivered = reached a reviewed, validated change (awaiting approval, committed or pushed), of runs that finished");
  console.log("clean     = delivered without any fix attempt or review correction\n");
  console.log(table("TOTAL", [s.total]));
  console.log(`\n${table("BY MODEL", s.byModel)}`);
  console.log(`\n${table("BY REPOSITORY", s.byRepo)}`);
  if (s.byWeek.length > 1) console.log(`\n${table("BY WEEK (starting)", s.byWeek)}`);
  if (s.byRole.length) {
    console.log("\nBY AGENT ROLE                model                         calls  failed  tokens in/out per call  struggle/call");
    for (const r of s.byRole) {
      console.log(
        [
          r.role.padEnd(28),
          r.model.slice(0, 29).padEnd(29),
          String(r.calls).padStart(6),
          pct(r.failureRate).padStart(7),
          `${k(r.avgInputTokens)} / ${k(r.avgOutputTokens)}`.padStart(23),
          r.strugglePerCall.toFixed(2).padStart(14),
        ].join(" "),
      );
    }
    console.log("\nstruggle/call = rejected submissions + re-asks per call. A role that struggles little and costs a lot is a");
    console.log("candidate for a cheaper model (LLM_MODEL_ID_<ROLE>); compare its rows here after switching.");
  } else {
    console.log("\nPer-role numbers appear for runs made from now on.");
  }
  return 0;
}
