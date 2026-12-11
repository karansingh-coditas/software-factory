/**
 * Model qualification suite (BLUEPRINT §4.3).
 *
 * Runs small, verifiable probes through the real agent runtime against the configured endpoint and
 * writes model_profile.json. Every probe has a deterministic oracle — no LLM judges another LLM here.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type TSchema } from "typebox";
import { TaskBrief } from "@factory/core";
import {
  invokeAgent,
  TRANSIENT_ERROR_KINDS,
  type AgentOutcome,
  type AgentSpec,
  type AgentUsage,
  type BuiltinTool,
  type FactoryPiRuntime,
  type ProviderErrorKind,
} from "@factory/pi-runtime";

export interface ProbeTrial {
  passed: boolean;
  detail: string;
  usage: AgentUsage;
  /** Set when the trial failed for infrastructure reasons (rate limit, outage); excluded from scoring. */
  infra?: ProviderErrorKind;
  /** How many times this trial was retried after a rate limit. */
  rateLimitRetries?: number;
}

export interface ProbeReport {
  id: string;
  description: string;
  trials: ProbeTrial[];
  /** Trials that produced a verdict on the model (i.e. not lost to infrastructure errors). */
  completedTrials: number;
  /** Pass rate over completed trials. */
  passRate: number;
  avgDurationMs: number;
  avgInvalidSubmissions: number;
  avgReasks: number;
}

export interface ModelProfile {
  provider: string;
  modelId: string;
  baseUrl: string;
  qualifiedAt: string;
  probes: ProbeReport[];
  overallPassRate: number;
  status: "qualified" | "not_qualified" | "inconclusive";
  qualified: boolean;
  /** Runtime adaptations derived from the probes (consumed by later phases). */
  recommendations: string[];
}

interface Probe {
  id: string;
  description: string;
  run(rt: FactoryPiRuntime, ws: string): Promise<ProbeTrial>;
}

const MIN_PASS_RATE = 0.8;

function agent<S extends TSchema>(role: string, systemPrompt: string, tools: BuiltinTool[], schema: S, submitDescription: string): AgentSpec<S> {
  return { role, systemPrompt, tools, outputSchema: schema, submitDescription, maxToolCalls: 12 };
}

const PROBES: Probe[] = [
  {
    id: "structured-brief",
    description: "Produce a nested TaskBrief from a short request via submit_result",
    async run(rt, ws) {
      const spec = agent(
        "triage",
        "You are the Triage agent of a software factory. Turn the user's request into a structured task brief. Be concise. Do not ask questions unless the task is impossible without an answer.",
        [],
        TaskBrief,
        "Submit the task brief.",
      );
      const out = await invokeAgent(rt, spec, {
        workspaceDir: ws,
        prompt: "Request: Add a `--version` flag to our CLI that prints the version from package.json and exits with code 0.",
      });
      if (!out.ok) return failTrial(out);
      const v = out.value;
      const ok = v.taskType === "feature" && v.requirements.length >= 1 && (v.tier === "trivial" || v.tier === "routine" || v.tier === "moderate");
      return { passed: ok, detail: ok ? "valid brief" : `valid schema but implausible: taskType=${v.taskType} tier=${v.tier}`, usage: out.usage };
    },
  },
  {
    id: "read-and-report",
    description: "Use the read tool to find a fact and submit it exactly",
    async run(rt, ws) {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      mkdirSync(join(ws, "config"), { recursive: true });
      writeFileSync(join(ws, "config", "settings.ini"), `[server]\nhost = 0.0.0.0\nport = ${code}\nworkers = 4\n`);
      const spec = agent(
        "explorer",
        "You are the Explorer agent. Answer questions about the repository by reading files. Never guess.",
        ["read", "ls", "find"],
        Type.Object({ port: Type.Integer(), file: Type.String() }),
        "Submit the port number and the file you found it in.",
      );
      const out = await invokeAgent(rt, spec, { workspaceDir: ws, prompt: "Which port does the server listen on? The setting is somewhere under config/." });
      if (!out.ok) return failTrial(out);
      const ok = String(out.value.port) === code;
      return { passed: ok, detail: ok ? "correct" : `expected ${code}, got ${out.value.port}`, usage: out.usage };
    },
  },
  {
    id: "exact-edit",
    description: "Make a targeted change with the exact-match edit tool without collateral changes",
    async run(rt, ws) {
      const original = [
        "export function total(items: { price: number; qty: number }[]): number {",
        "  let sum = 0;",
        "  for (const item of items) {",
        "    sum += item.price;",
        "  }",
        "  return sum;",
        "}",
        "",
        "export const CURRENCY = \"EUR\";",
        "",
      ].join("\n");
      mkdirSync(join(ws, "src"), { recursive: true });
      writeFileSync(join(ws, "src", "cart.ts"), original);
      const spec = agent(
        "implementer",
        "You are the Implementer agent. Make the smallest correct change. Read a file before editing it. Use the edit tool; do not rewrite whole files.",
        ["read", "edit", "ls"],
        Type.Object({ filesChanged: Type.Array(Type.String()), summary: Type.String() }),
        "Submit the files you changed and a one-line summary.",
      );
      const out = await invokeAgent(rt, spec, {
        workspaceDir: ws,
        prompt: "Bug: `total` in src/cart.ts ignores quantity. Fix it so each item contributes price * qty. Change nothing else.",
      });
      const after = readFileSync(join(ws, "src", "cart.ts"), "utf8");
      const fixed = /sum\s*\+=\s*item\.price\s*\*\s*item\.qty|sum\s*\+=\s*item\.qty\s*\*\s*item\.price/.test(after);
      const untouched = after.includes('export const CURRENCY = "EUR";') && after.split("\n").length <= original.split("\n").length + 1;
      if (!out.ok) return { ...failTrial(out), detail: `${failure(out)}; file ${fixed ? "was" : "was not"} fixed` };
      const ok = fixed && untouched;
      return { passed: ok, detail: ok ? "fixed with minimal change" : `fixed=${fixed} untouched=${untouched}`, usage: out.usage };
    },
  },
  {
    id: "classify-strict",
    description: "Constrained enum classification with no tools (tests schema adherence on small outputs)",
    async run(rt, ws) {
      const spec = agent(
        "triage",
        "Classify commit messages into Conventional Commit types.",
        [],
        Type.Object({ type: Type.Union([Type.Literal("feat"), Type.Literal("fix"), Type.Literal("docs"), Type.Literal("refactor"), Type.Literal("test"), Type.Literal("chore")]) }),
        "Submit the single best type.",
      );
      const out = await invokeAgent(rt, spec, { workspaceDir: ws, prompt: 'Commit message: "Correct off-by-one error in pagination when page size is 1"' });
      if (!out.ok) return failTrial(out);
      return { passed: out.value.type === "fix", detail: `got ${out.value.type}`, usage: out.usage };
    },
  },
];

export class EndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointError";
  }
}

/** Hints for provider errors whose fix is known. */
function hintFor(error: string): string {
  if (/thought_signature/.test(error)) {
    return "Gemini 3 needs thought signatures echoed back, which only Pi's native Gemini adapter does. Set LLM_API=google-generative-ai and LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta";
  }
  if (/Unknown name .{0,4}store/.test(error)) return "The endpoint rejects the `store` field. Set LLM_COMPAT_SUPPORTS_STORE=false.";
  if (/developer/.test(error) && /role/.test(error)) return "The endpoint rejects the `developer` role. Set LLM_COMPAT_SUPPORTS_DEVELOPER_ROLE=false.";
  if (/max_completion_tokens/.test(error)) return "The endpoint expects `max_tokens`. Set LLM_COMPAT_MAX_TOKENS_FIELD=max_tokens.";
  return "Check LLM_BASE_URL, LLM_API_KEY and LLM_MODEL_ID. If the endpoint rejects a request field, set the matching LLM_COMPAT_* flag (see .env.example).";
}

export interface QualifyOptions {
  trials: number;
  probeIds?: string[];
  onProgress?: (msg: string) => void;
  /** Wait before retrying a trial that hit a rate limit. Default 30s. */
  rateLimitWaitMs?: number;
  /** Rate-limit retries per trial. Default 2. */
  rateLimitRetries?: number;
  /** Pause between trials, to stay under low request-per-minute quotas. Default 0. */
  delayBetweenTrialsMs?: number;
}

type RateLimitOpts = Required<Pick<QualifyOptions, "rateLimitWaitMs" | "rateLimitRetries">>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run fn, waiting out rate limits. Other failures are returned as-is. */
async function withRateLimitRetry<T extends { infra?: ProviderErrorKind; rateLimitRetries?: number }>(
  fn: () => Promise<T>,
  opts: RateLimitOpts,
  log: (m: string) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const result = await fn();
    if (result.infra !== "rate_limit" || attempt >= opts.rateLimitRetries) return { ...result, rateLimitRetries: attempt };
    log(`  … rate limited; waiting ${Math.round(opts.rateLimitWaitMs / 1000)}s before retrying (${attempt + 1}/${opts.rateLimitRetries})`);
    await sleep(opts.rateLimitWaitMs);
  }
}

/**
 * One cheap round-trip before the suite: a tool call, then a submission. Two turns, because several
 * endpoints only break on the follow-up request (e.g. Gemini thought signatures). A broken endpoint must
 * surface as its real error with a fix, not as N "model failed" probe results.
 */
export async function preflight(rt: FactoryPiRuntime, opts: RateLimitOpts, log: (m: string) => void): Promise<void> {
  const { out } = await withRateLimitRetry(async () => {
    const ws = mkdtempSync(join(tmpdir(), "sf-qualify-preflight-"));
    writeFileSync(join(ws, "token.txt"), "preflight-ok\n");
    const spec = agent(
      "preflight",
      "You are a connectivity check. Read token.txt with the read tool, then call submit_result with its exact contents.",
      ["read"],
      Type.Object({ token: Type.String() }),
      "Submit the contents of token.txt.",
    );
    const out = await invokeAgent(rt, spec, { workspaceDir: ws, prompt: "Read token.txt, then submit its contents." }, { submitReasks: 1 });
    return { out, ...(!out.ok && out.reason === "error" ? { infra: out.errorKind } : {}) };
  }, opts, log);

  if (!out.ok && out.reason === "error") {
    throw new EndpointError(
      `Model endpoint check failed for ${rt.config.llm.provider}/${rt.config.llm.modelId} at ${rt.config.llm.baseUrl} (${out.errorKind}):\n` +
        `  ${out.error.slice(0, 600)}\n\n${hintFor(out.error)}`,
    );
  }
}

function failure(out: { reason: string; error?: string }): string {
  return `no valid result (${out.reason}${out.error ? `: ${out.error.slice(0, 300)}` : ""})`;
}

function failTrial(out: Exclude<AgentOutcome<unknown>, { ok: true }>): ProbeTrial {
  const infra = out.reason === "error" && TRANSIENT_ERROR_KINDS.has(out.errorKind) ? out.errorKind : undefined;
  return { passed: false, detail: failure(out), usage: out.usage, ...(infra ? { infra } : {}) };
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const ZERO_USAGE: AgentUsage = { inputTokens: 0, outputTokens: 0, toolCalls: 0, durationMs: 0, invalidSubmissions: 0, reasks: 0, costUsd: 0 };

export async function qualifyModel(rt: FactoryPiRuntime, opts: QualifyOptions): Promise<ModelProfile> {
  const log = opts.onProgress ?? (() => {});
  const rl: RateLimitOpts = { rateLimitWaitMs: opts.rateLimitWaitMs ?? 30_000, rateLimitRetries: opts.rateLimitRetries ?? 2 };
  await preflight(rt, rl, log);
  const selected = opts.probeIds?.length ? PROBES.filter((p) => opts.probeIds!.includes(p.id)) : PROBES;
  const reports: ProbeReport[] = [];
  let first = true;

  for (const probe of selected) {
    const trials: ProbeTrial[] = [];
    for (let i = 0; i < opts.trials; i++) {
      if (!first && opts.delayBetweenTrialsMs) await sleep(opts.delayBetweenTrialsMs);
      first = false;
      const trial = await withRateLimitRetry(async (): Promise<ProbeTrial> => {
        const ws = mkdtempSync(join(tmpdir(), `sf-qualify-${probe.id}-`));
        try {
          return await probe.run(rt, ws);
        } catch (err) {
          return { passed: false, detail: `probe crashed: ${err instanceof Error ? err.message : String(err)}`, usage: ZERO_USAGE };
        }
      }, rl, log);
      trials.push(trial);
      const verdict = trial.passed ? "PASS" : trial.infra ? "SKIP" : "FAIL";
      log(`  ${verdict} ${probe.id} #${i + 1} (${(trial.usage.durationMs / 1000).toFixed(1)}s) ${trial.infra ? `[${trial.infra}, not counted] ` : ""}${trial.detail}`);
    }
    const completed = trials.filter((t) => !t.infra);
    reports.push({
      id: probe.id,
      description: probe.description,
      trials,
      completedTrials: completed.length,
      passRate: completed.length ? completed.filter((t) => t.passed).length / completed.length : 0,
      avgDurationMs: Math.round(avg(completed.map((t) => t.usage.durationMs))),
      avgInvalidSubmissions: avg(completed.map((t) => t.usage.invalidSubmissions)),
      avgReasks: avg(completed.map((t) => t.usage.reasks)),
    });
  }

  const overall = avg(reports.map((r) => r.passRate));
  const inconclusive = reports.some((r) => r.completedTrials < Math.ceil(opts.trials / 2));
  const passes = overall >= MIN_PASS_RATE && reports.every((r) => r.passRate >= 0.5);
  const status = inconclusive ? "inconclusive" : passes ? "qualified" : "not_qualified";

  const recommendations: string[] = [];
  const judged = (id: string) => reports.find((r) => r.id === id && r.completedTrials > 0);
  if (inconclusive) recommendations.push("Too many trials were lost to rate limits or outages to judge the model. Re-run later, or pass --delay to pace requests.");
  if ((judged("exact-edit")?.passRate ?? 1) < MIN_PASS_RATE) recommendations.push("Edit reliability is low: prefer whole-file writes for small files and keep work units tiny.");
  if (reports.some((r) => r.avgReasks > 0.5)) recommendations.push("Model often answers in prose instead of calling submit_result: enable JSON-in-text fallback mode (P1).");
  if (reports.some((r) => r.avgInvalidSubmissions > 0.5)) recommendations.push("Frequent schema violations: simplify output schemas and add few-shot examples.");
  if ((judged("structured-brief")?.passRate ?? 1) < MIN_PASS_RATE) recommendations.push("Nested structured output is unreliable: split Triage output into smaller calls.");

  return {
    provider: rt.config.llm.provider,
    modelId: rt.config.llm.modelId,
    baseUrl: rt.config.llm.baseUrl,
    qualifiedAt: new Date().toISOString(),
    probes: reports,
    overallPassRate: overall,
    status,
    qualified: status === "qualified",
    recommendations,
  };
}

export const PROBE_IDS = PROBES.map((p) => p.id);
