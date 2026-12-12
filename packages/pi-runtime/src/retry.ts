/**
 * Factory-level patience for rate limits. Pi retries quickly (seconds); quota windows are often a minute,
 * and some providers word per-minute limits as "quota exceeded", which Pi treats as final.
 */
import type { Static, TSchema } from "typebox";
import { invokeAgent, type AgentEvent, type AgentOutcome, type AgentSpec, type InvokeInput, type InvokeOptions } from "./invoke.ts";
import type { FactoryPiRuntime } from "./runtime.ts";

export interface RateLimitPolicy {
  /** Wait before retrying after a rate limit. */
  waitMs: number;
  /** Retries after a rate limit. */
  retries: number;
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = { waitMs: 30_000, retries: 3 };

export type RetryEvent = { type: "rate_limited"; role: string; attempt: number; waitMs: number };

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * invokeAgent, but a rate-limited invocation is retried from scratch after a wait.
 * Only use for invocations that are safe to repeat (fresh session; workspace edits are idempotent or
 * the caller re-validates afterwards).
 */
export async function invokeWithRetry<S extends TSchema>(
  rt: FactoryPiRuntime,
  spec: AgentSpec<S>,
  input: InvokeInput,
  opts: InvokeOptions & { rateLimit?: RateLimitPolicy; onRetry?: (e: RetryEvent) => void } = {},
): Promise<AgentOutcome<Static<S>>> {
  const policy = opts.rateLimit ?? DEFAULT_RATE_LIMIT_POLICY;
  for (let attempt = 0; ; attempt++) {
    const out = await invokeAgent(rt, spec, input, opts);
    const limited = !out.ok && out.reason === "error" && out.errorKind === "rate_limit";
    if (!limited || attempt >= policy.retries || input.signal?.aborted) return out;
    opts.onRetry?.({ type: "rate_limited", role: spec.role, attempt: attempt + 1, waitMs: policy.waitMs });
    await sleep(policy.waitMs, input.signal);
    // Cancelled or interrupted while waiting: report it as such instead of starting another attempt.
    if (input.signal?.aborted) return { ok: false, reason: "aborted", usage: out.usage, ...(out.sessionFile ? { sessionFile: out.sessionFile } : {}) };
  }
}

export type { AgentEvent };
