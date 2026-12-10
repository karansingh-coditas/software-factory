/** Shared, per-run state and helpers passed to every stage. */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoKnowledge } from "@factory/agents";
import type { CommitIdentity } from "@factory/git";
import {
  invokeWithRetry,
  type AgentEvent,
  type AgentOutcome,
  type AgentSpec,
  type CustomTool,
  type FactoryPiRuntime,
} from "@factory/pi-runtime";
import type { DiscoveredCommand, RepoProfile } from "@factory/repo-intel";
import { passed, runChecks, type CheckRun } from "@factory/validation";
import type { Static, TSchema } from "typebox";
import type { RunEvent, RunOptions, Stage } from "./types.ts";

export interface RunContext {
  opts: RunOptions;
  rt: FactoryPiRuntime;
  runId: string;
  runDir: string;
  ws: string;
  logs: string;
  sessions: string;
  identity: CommitIdentity;
  checkTimeoutMs: number;
  usage: { agentCalls: number; inputTokens: number; outputTokens: number };
  currentStage: Stage;
  emit(e: RunEvent): void;
  save(name: string, data: unknown): void;
  /** Invoke an agent with rate-limit retry, event forwarding and usage accounting. */
  agent<S extends TSchema>(spec: AgentSpec<S>, prompt: string, customTools?: readonly CustomTool[]): Promise<AgentOutcome<Static<S>>>;
  /** Run all checks and emit their results. */
  check(label: string): Promise<CheckRun>;
  // Filled in as the run progresses.
  profile?: RepoProfile;
  checks?: DiscoveredCommand[];
  baseline?: CheckRun;
  rk?: RepoKnowledge;
  baseSha?: string;
}

export class RunCancelled extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "RunCancelled";
  }
}

export function createRunContext(args: { opts: RunOptions; runId: string; runDir: string; identity: CommitIdentity }): RunContext {
  const { opts, runId, runDir } = args;
  const ws = join(runDir, "workspace");
  const artifacts = join(runDir, "artifacts");
  const logs = join(runDir, "logs");
  const sessions = join(runDir, "pi-sessions");

  const ctx: RunContext = {
    opts,
    rt: opts.rt,
    runId,
    runDir,
    ws,
    logs,
    sessions,
    identity: args.identity,
    checkTimeoutMs: opts.checkTimeoutMs ?? 10 * 60_000,
    usage: { agentCalls: 0, inputTokens: 0, outputTokens: 0 },
    currentStage: "prepare",
    emit(e) {
      // Cancellation is honoured at every stage boundary (agents also receive the abort signal).
      if (e.type === "stage" && e.status === "start" && opts.signal?.aborted) throw new RunCancelled();
      if (e.type === "stage" && e.status === "start") ctx.currentStage = e.stage;
      appendFileSync(join(runDir, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
      opts.onEvent?.(e);
    },
    save(name, data) {
      writeFileSync(join(artifacts, name), JSON.stringify(data, null, 2) + "\n");
    },
    async agent(spec, prompt, customTools) {
      const out = await invokeWithRetry(
        opts.rt,
        spec,
        { prompt, workspaceDir: ws, sessionDir: sessions, ...(customTools ? { customTools } : {}), ...(opts.signal ? { signal: opts.signal } : {}) },
        {
          onEvent: (event: AgentEvent) => ctx.emit({ type: "agent", event }),
          onRetry: (e) => ctx.emit({ type: "rate_limited", role: e.role, waitMs: e.waitMs, attempt: e.attempt }),
          ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}),
        },
      );
      ctx.usage.agentCalls++;
      ctx.usage.inputTokens += out.usage.inputTokens;
      ctx.usage.outputTokens += out.usage.outputTokens;
      return out;
    },
    async check(label) {
      const run = await runChecks(ctx.checks ?? [], { cwd: ws, timeoutMs: ctx.checkTimeoutMs, logDir: logs, label, knownSecrets: opts.rt.knownSecrets });
      for (const r of run.results) ctx.emit({ type: "check", label, result: { kind: r.kind, command: r.command, ok: passed(r), durationMs: r.durationMs } });
      return run;
    },
  };
  return ctx;
}
