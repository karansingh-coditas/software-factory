/** Metrics page (P8): quality and cost per model, repository and agent role, from the run files. */
import { useEffect, useState } from "react";
import { api, type StatsResponse } from "./api.ts";

type Group = StatsResponse["total"];
type RunPoint = StatsResponse["recent"][number];

const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const k = (x: number | null) => (x === null ? "–" : x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(Math.round(x)));
const dur = (ms: number | null) => (ms === null ? "–" : ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat-tile">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint ? <div className="stat-hint">{hint}</div> : null}
    </div>
  );
}

function GroupTable({ title, rows }: { title: string; rows: Group[] }) {
  if (!rows.length) return null;
  return (
    <div className="card spaced">
      <h2>{title}</h2>
      <div className="table-scroll">
        <table className="list metrics">
          <thead>
            <tr>
              <th></th><th className="num">Runs</th><th className="num">Delivered</th><th className="num">Escalated</th><th className="num">Clean</th>
              <th className="num">Fixes/run</th><th className="num">Tokens in / out per run</th><th className="num">Median time</th><th className="num">Pushed</th><th className="num">PRs</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((g) => (
              <tr key={g.key}>
                <td className="mono">{g.key}</td>
                <td className="num">{g.runs}</td>
                <td className="num">{pct(g.successRate)} <span className="muted">({g.delivered}/{g.decided})</span></td>
                <td className="num">{pct(g.escalationRate)}</td>
                <td className="num">{pct(g.cleanRate)}</td>
                <td className="num">{g.avgFixAttempts === null ? "–" : g.avgFixAttempts.toFixed(2)}</td>
                <td className="num">{k(g.avgInputTokens)} / {k(g.avgOutputTokens)}</td>
                <td className="num">{dur(g.medianDurationMs)}</td>
                <td className="num">{g.pushed}</td>
                <td className="num">{g.pullRequests}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Tokens per run, most recent runs, one series: bar height = total tokens. Hover shows the run. */
function TokensChart({ runs, onOpen }: { runs: RunPoint[]; onOpen: (id: string) => void }) {
  const [hover, setHover] = useState<number>();
  if (runs.length < 2) return null;
  const W = 720;
  const H = 160;
  const pad = { l: 44, r: 8, t: 8, b: 20 };
  const max = Math.max(...runs.map((r) => r.inputTokens + r.outputTokens), 1);
  const step = (W - pad.l - pad.r) / runs.length;
  const barW = Math.max(3, step - 2); // 2px surface gap between adjacent bars
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const ticks = [0, max / 2, max];
  const h = hover !== undefined ? runs[hover] : undefined;
  return (
    <div className="card spaced">
      <h2>Tokens per run <span className="muted" style={{ fontWeight: 400 }}>(last {runs.length} runs, input + output)</span></h2>
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Tokens per run for recent runs" className="chart" onMouseLeave={() => setHover(undefined)}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="grid" />
              <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="axis">{k(t)}</text>
            </g>
          ))}
          {runs.map((r, i) => {
            const total = r.inputTokens + r.outputTokens;
            const x = pad.l + i * step + (step - barW) / 2;
            const top = y(total);
            const bottom = y(0);
            const rad = Math.min(4, barW / 2, bottom - top);
            // Rounded data-end at the top, square at the baseline.
            const d = `M${x},${bottom} V${top + rad} Q${x},${top} ${x + rad},${top} H${x + barW - rad} Q${x + barW},${top} ${x + barW},${top + rad} V${bottom} Z`;
            return (
              <g key={r.runId}>
                <path d={d} className={`bar ${hover === i ? "hot" : ""}`} />
                {/* Hit target: the full column, larger than the mark. */}
                <rect x={pad.l + i * step} y={pad.t} width={step} height={H - pad.t - pad.b} fill="transparent" style={{ cursor: "pointer" }} onMouseEnter={() => setHover(i)} onClick={() => onOpen(r.runId)} />
              </g>
            );
          })}
        </svg>
        {h ? (
          <div className="chart-tip" style={{ left: `${((pad.l + (hover! + 0.5) * step) / W) * 100}%` }}>
            <b>{h.repo}</b> · {h.status ?? "running"}
            <div>{k(h.inputTokens)} in / {k(h.outputTokens)} out · {dur(h.durationMs)}</div>
            <div className="muted">{h.model} · {new Date(h.startedAt).toLocaleString()}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Metrics({ onOpen }: { onOpen: (id: string) => void }) {
  const [since, setSince] = useState<number | undefined>(30);
  const [stats, setStats] = useState<StatsResponse>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.stats(since).then(setStats, (e: Error) => setError(e.message));
  }, [since]);
  if (error) return <div className="page"><div className="error">{error}</div></div>;
  if (!stats) return <div className="page muted">Loading…</div>;
  const t = stats.total;
  return (
    <div className="page">
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>Metrics</h1>
        <div className="segmented range" role="tablist">
          {[7, 30, 90, undefined].map((d) => (
            <button key={String(d)} role="tab" aria-selected={since === d} className={since === d ? "active" : ""} onClick={() => setSince(d)}>
              {d ? `${d} days` : "All time"}
            </button>
          ))}
        </div>
      </div>
      {t.runs === 0 ? (
        <div className="card">No runs in this period.</div>
      ) : (
        <>
          <div className="stat-row">
            <Tile label="Runs" value={String(t.runs)} hint={`${t.needsInput} waited for answers`} />
            <Tile label="Delivered" value={pct(t.successRate)} hint={`${t.delivered} of ${t.decided} finished runs`} />
            <Tile label="Clean" value={pct(t.cleanRate)} hint="no fix attempt or review correction" />
            <Tile label="Escalated" value={pct(t.escalationRate)} />
            <Tile label="Tokens per run" value={`${k(t.avgInputTokens)} / ${k(t.avgOutputTokens)}`} hint="input / output" />
            <Tile label="Median time" value={dur(t.medianDurationMs)} />
          </div>
          <TokensChart runs={stats.recent} onOpen={onOpen} />
          <GroupTable title="By model" rows={stats.byModel} />
          <GroupTable title="By repository" rows={stats.byRepo} />
          <div className="card spaced">
            <h2>By agent role</h2>
            {stats.byRole.length ? (
              <>
                <div className="table-scroll">
                  <table className="list metrics">
                    <thead>
                      <tr><th>Role</th><th>Model</th><th className="num">Calls</th><th className="num">Failed</th><th className="num">Tokens in / out per call</th><th className="num">Struggle / call</th></tr>
                    </thead>
                    <tbody>
                      {stats.byRole.map((r) => (
                        <tr key={`${r.role}-${r.model}`}>
                          <td>{r.role}</td>
                          <td className="mono">{r.model}</td>
                          <td className="num">{r.calls}</td>
                          <td className="num">{pct(r.failureRate)}</td>
                          <td className="num">{k(r.avgInputTokens)} / {k(r.avgOutputTokens)}</td>
                          <td className="num">{r.strugglePerCall.toFixed(2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="hint">
                  Struggle = rejected submissions and re-asks per call. A role that costs a lot but rarely struggles is a candidate for a cheaper
                  model: set <span className="mono">LLM_MODEL_ID_&lt;ROLE&gt;</span> in .env, then compare its new row here.
                </p>
              </>
            ) : (
              <p className="hint">Per-role numbers are recorded for runs started from now on.</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
