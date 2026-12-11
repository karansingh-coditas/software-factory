/** Metrics page (P8): quality and cost per model, repository and agent role, from the run files. */
import { useEffect, useState } from "react";
import { Bar, BarChart, CartesianGrid, YAxis } from "recharts";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ChartContainer,
  ChartTooltip,
  type ChartConfig,
  PageState,
  StatCard,
  StatCardRow,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  ToggleGroup,
  ToggleGroupItem,
} from "@coditas-ai/sunset-ui";
import { api, type StatsResponse } from "./api.ts";
import { ErrorAlert } from "./components.tsx";

type Group = StatsResponse["total"];
type RunPoint = StatsResponse["recent"][number];

const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const k = (x: number | null) => (x === null ? "–" : x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(Math.round(x)));
const dur = (ms: number | null) => (ms === null ? "–" : ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${Math.round(ms / 1000)} s`);

function GroupTable({ title, rows }: { title: string; rows: Group[] }) {
  if (!rows.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent collapse={false}>
        <Table density="compact" bleed>
          <TableHeader>
            <TableRow>
              <TableHead />
              <TableHead align="numeric">Runs</TableHead>
              <TableHead align="numeric">Delivered</TableHead>
              <TableHead align="numeric">Escalated</TableHead>
              <TableHead align="numeric">Clean</TableHead>
              <TableHead align="numeric">Fixes/run</TableHead>
              <TableHead align="numeric">Tokens in / out per run</TableHead>
              <TableHead align="numeric">Median time</TableHead>
              <TableHead align="numeric">Pushed</TableHead>
              <TableHead align="numeric">PRs</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((g) => (
              <TableRow key={g.key}>
                <TableCell><span className="mono">{g.key}</span></TableCell>
                <TableCell align="numeric">{g.runs}</TableCell>
                <TableCell align="numeric">{pct(g.successRate)} <span className="muted">({g.delivered}/{g.decided})</span></TableCell>
                <TableCell align="numeric">{pct(g.escalationRate)}</TableCell>
                <TableCell align="numeric">{pct(g.cleanRate)}</TableCell>
                <TableCell align="numeric">{g.avgFixAttempts === null ? "–" : g.avgFixAttempts.toFixed(2)}</TableCell>
                <TableCell align="numeric">{k(g.avgInputTokens)} / {k(g.avgOutputTokens)}</TableCell>
                <TableCell align="numeric">{dur(g.medianDurationMs)}</TableCell>
                <TableCell align="numeric">{g.pushed}</TableCell>
                <TableCell align="numeric">{g.pullRequests}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

const chartConfig = { total: { label: "Tokens", color: "var(--sunset-chart-1)" } } satisfies ChartConfig;

/** The run under the pointer, with its tokens, time and model. */
function RunTip({ active, payload }: { active?: boolean; payload?: readonly { payload?: RunPoint }[] }) {
  const h = active ? payload?.[0]?.payload : undefined;
  if (!h) return null;
  return (
    <div className="chart-tip">
      <b>{h.repo}</b> · {h.status ?? "running"}
      <div>{k(h.inputTokens)} in / {k(h.outputTokens)} out · {dur(h.durationMs)}</div>
      <div className="muted">{h.model} · {new Date(h.startedAt).toLocaleString()}</div>
    </div>
  );
}

/** Tokens per run, most recent runs, one series: bar height = total tokens. Hover shows the run; click opens it. */
function TokensChart({ runs, onOpen }: { runs: RunPoint[]; onOpen: (id: string) => void }) {
  if (runs.length < 2) return null;
  const data = runs.map((r) => ({ ...r, total: r.inputTokens + r.outputTokens }));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tokens per run</CardTitle>
        <CardDescription>Last {runs.length} runs, input + output. Click a bar to open its run.</CardDescription>
      </CardHeader>
      <CardContent>
        <ChartContainer config={chartConfig} height={180}>
          <BarChart data={data} accessibilityLayer>
            <CartesianGrid vertical={false} />
            <YAxis tickFormatter={(v: number) => k(v)} tickLine={false} axisLine={false} width={44} />
            <ChartTooltip content={<RunTip />} />
            <Bar
              dataKey="total"
              fill="var(--color-total)"
              radius={[4, 4, 0, 0]}
              cursor="pointer"
              onClick={(d: { payload?: RunPoint }) => {
                if (d.payload) onOpen(d.payload.runId);
              }}
            />
          </BarChart>
        </ChartContainer>
      </CardContent>
    </Card>
  );
}

const RANGES = [["7", 7], ["30", 30], ["90", 90], ["all", undefined]] as const;

export function Metrics({ onOpen }: { onOpen: (id: string) => void }) {
  const [since, setSince] = useState<number | undefined>(30);
  const [stats, setStats] = useState<StatsResponse>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.stats(since).then(setStats, (e: Error) => setError(e.message));
  }, [since]);
  if (error) return <div className="page"><ErrorAlert>{error}</ErrorAlert></div>;
  if (!stats) return <div className="page"><PageState state="loading" title="Loading metrics…" /></div>;
  const t = stats.total;
  const range = RANGES.find(([, d]) => d === since)?.[0] ?? "all";
  return (
    <div className="page">
      <Card>
        <CardHeader>
          <CardTitle level={1}>Metrics</CardTitle>
          <CardDescription>Quality and cost per model, repository and agent role.</CardDescription>
          <CardAction>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={range}
              onValueChange={(v: string) => {
                const hit = RANGES.find(([key]) => key === v);
                if (hit) setSince(hit[1]);
              }}
            >
              {RANGES.map(([key, d]) => (
                <ToggleGroupItem key={key} value={key}>{d ? `${d} days` : "All time"}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardAction>
        </CardHeader>
      </Card>
      {t.runs === 0 ? (
        <Card>
          <CardContent>No runs in this period.</CardContent>
        </Card>
      ) : (
        <>
          <StatCardRow wrap>
            <StatCard label="Runs" value={String(t.runs)} description={`${t.needsInput} waited for answers`} />
            <StatCard label="Delivered" value={pct(t.successRate)} description={`${t.delivered} of ${t.decided} finished runs`} />
            <StatCard label="Clean" value={pct(t.cleanRate)} description="no fix attempt or review correction" />
            <StatCard label="Escalated" value={pct(t.escalationRate)} />
            <StatCard label="Tokens per run" value={`${k(t.avgInputTokens)} / ${k(t.avgOutputTokens)}`} description="input / output" />
            <StatCard label="Median time" value={dur(t.medianDurationMs)} />
          </StatCardRow>
          <TokensChart runs={stats.recent} onOpen={onOpen} />
          <GroupTable title="By model" rows={stats.byModel} />
          <GroupTable title="By repository" rows={stats.byRepo} />
          <Card>
            <CardHeader>
              <CardTitle>By agent role</CardTitle>
              <CardDescription>
                {stats.byRole.length ? (
                  <>
                    Struggle = rejected submissions and re-asks per call. A role that costs a lot but rarely struggles is a candidate for a cheaper
                    model: set <span className="mono">LLM_MODEL_ID_&lt;ROLE&gt;</span> in .env, then compare its new row here.
                  </>
                ) : (
                  "Per-role numbers are recorded for runs started from now on."
                )}
              </CardDescription>
            </CardHeader>
            {stats.byRole.length ? (
              <CardContent collapse={false}>
                <Table density="compact" bleed>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Role</TableHead>
                      <TableHead>Model</TableHead>
                      <TableHead align="numeric">Calls</TableHead>
                      <TableHead align="numeric">Failed</TableHead>
                      <TableHead align="numeric">Tokens in / out per call</TableHead>
                      <TableHead align="numeric">Struggle / call</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {stats.byRole.map((r) => (
                      <TableRow key={`${r.role}-${r.model}`}>
                        <TableCell>{r.role}</TableCell>
                        <TableCell><span className="mono">{r.model}</span></TableCell>
                        <TableCell align="numeric">{r.calls}</TableCell>
                        <TableCell align="numeric">{pct(r.failureRate)}</TableCell>
                        <TableCell align="numeric">{k(r.avgInputTokens)} / {k(r.avgOutputTokens)}</TableCell>
                        <TableCell align="numeric">{r.strugglePerCall.toFixed(2)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            ) : null}
          </Card>
        </>
      )}
    </div>
  );
}
