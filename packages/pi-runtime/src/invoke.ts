/**
 * invokeAgent: one AgentSpec + one input → one short, fresh, locked-down Pi session → one typed result.
 * (BLUEPRINT §5.2, AD-3, AD-4)
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { classifyProviderError, type ProviderErrorKind } from "./errors.ts";
import { createGuardExtension, type GuardEvent } from "./guard.ts";
import { DEFAULT_PROTECTED_WRITE_PATHS } from "./policy.ts";
import { redact } from "./redact.ts";
import type { FactoryPiRuntime } from "./runtime.ts";
import { createSubmitTool, SUBMIT_TOOL_NAME } from "./submit.ts";

/** Pi built-in tools an agent may be granted. Shell tools are deliberately absent until sandbox_exec (P6). */
export type BuiltinTool = "read" | "edit" | "write" | "grep" | "find" | "ls";

export interface AgentSpec<S extends TSchema> {
  role: string;
  systemPrompt: string;
  tools: readonly BuiltinTool[];
  outputSchema: S;
  /** Tells the model what to put in submit_result. */
  submitDescription: string;
  /** Extra semantic checks beyond the schema; return problems to reject the submission. */
  validate?: (value: Static<S>) => string[];
  maxToolCalls?: number;
  /** Rejected submit_result calls tolerated before the session is ended (default 4). */
  maxInvalidSubmissions?: number;
}

/** A factory-provided tool (e.g. run_check), granted per invocation in addition to the spec's built-ins. */
export type CustomTool = ToolDefinition<any, any, any>;

export interface InvokeInput {
  /** The task message (context pack already rendered in). */
  prompt: string;
  /** Repository workspace the agent operates on. */
  workspaceDir: string;
  /** Persist the Pi session JSONL here (audit). In-memory when omitted. */
  sessionDir?: string;
  /** Workspace-relative protected paths this invocation may nevertheless write. */
  writeExceptions?: readonly string[];
  /** Extra factory tools for this invocation; they are added to the guard's allowlist. */
  customTools?: readonly CustomTool[];
  signal?: AbortSignal;
}

export type AgentEvent =
  | { type: "tool_start"; role: string; toolName: string; args: unknown }
  | { type: "tool_end"; role: string; toolName: string; isError: boolean; /** Short reason when isError. */ error?: string }
  | { type: "assistant_text"; role: string; text: string }
  /** One model reply: why it stopped and how full the context was (tokens sent + written). */
  | { type: "turn"; role: string; stopReason: string; contextTokens: number; outputTokens: number; contextWindow: number }
  | { type: "guard"; role: string; event: GuardEvent }
  | { type: "reask"; role: string; attempt: number };

/**
 * Tool-call budget for a role: FACTORY_MAX_TOOL_CALLS_<ROLE> when set (an exact role such as "triage",
 * or its family, so REVIEWER covers "reviewer-correctness"), else the agent's own default, else 40.
 */
export function toolBudget(rt: Pick<FactoryPiRuntime, "config">, spec: Pick<AgentSpec<TSchema>, "role" | "maxToolCalls">): number {
  const budgets = rt.config.llm.toolBudgets ?? {};
  const role = spec.role.toLowerCase();
  return budgets[role] ?? budgets[role.split("-")[0]!] ?? spec.maxToolCalls ?? 40;
}

/** Plain text of a tool result ({ content: [{ type: "text", text }] } or anything else). */
function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (Array.isArray(content)) return content.flatMap((c) => (c && typeof c === "object" && "text" in c ? [String((c as { text: unknown }).text)] : [])).join("\n");
  return typeof result === "string" ? result : "";
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  durationMs: number;
  invalidSubmissions: number;
  reasks: number;
}

export type AgentOutcome<T> =
  | { ok: true; value: T; usage: AgentUsage; sessionFile?: string }
  | { ok: false; reason: "no_result" | "aborted"; error?: string; usage: AgentUsage; sessionFile?: string }
  | { ok: false; reason: "error"; error: string; errorKind: ProviderErrorKind; usage: AgentUsage; sessionFile?: string };

export interface InvokeOptions {
  submitReasks?: number;
  onEvent?: (e: AgentEvent) => void;
}

const REASK = `You have not called ${SUBMIT_TOOL_NAME} yet. Call ${SUBMIT_TOOL_NAME} now with your result. Do not reply with plain text.`;

export async function invokeAgent<S extends TSchema>(
  rt: FactoryPiRuntime,
  spec: AgentSpec<S>,
  input: InvokeInput,
  opts: InvokeOptions = {},
): Promise<AgentOutcome<Static<S>>> {
  const started = Date.now();
  const emit = opts.onEvent ?? (() => {});
  const { tool: submitTool, capture } = createSubmitTool(spec.outputSchema, {
    description: spec.submitDescription,
    constrainedSampling: rt.config.llm.constrainedSampling,
    ...(spec.validate ? { validate: spec.validate } : {}),
  });

  const extraTools = input.customTools ?? [];
  const allowedTools = [...spec.tools, ...extraTools.map((t) => t.name), SUBMIT_TOOL_NAME];
  const guard = createGuardExtension({
    policy: {
      workspaceDir: input.workspaceDir,
      allowedTools,
      protectedWritePaths: DEFAULT_PROTECTED_WRITE_PATHS,
      writeExceptions: input.writeExceptions ?? [],
    },
    knownSecrets: rt.knownSecrets,
    maxToolCalls: toolBudget(rt, spec),
    onEvent: (event) => emit({ type: "guard", role: spec.role, event }),
  });

  // The repo is untrusted: no project trust, no discovered extensions/skills/prompts/themes/context files,
  // and an explicit system prompt (+ empty append list) so no SYSTEM.md / APPEND_SYSTEM.md is picked up.
  const settingsManager = SettingsManager.inMemory(
    {
      compaction: { enabled: true },
      retry: { enabled: rt.config.llm.retry.maxRetries > 0, ...rt.config.llm.retry },
    },
    { projectTrusted: false },
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: input.workspaceDir,
    agentDir: rt.paths.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: spec.systemPrompt,
    appendSystemPrompt: [],
    extensionFactories: [guard],
  });
  await resourceLoader.reload();

  const sessionManager = input.sessionDir
    ? SessionManager.create(input.workspaceDir, input.sessionDir)
    : SessionManager.inMemory(input.workspaceDir);

  const { session } = await createAgentSession({
    cwd: input.workspaceDir,
    agentDir: rt.paths.agentDir,
    modelRuntime: rt.modelRuntime,
    model: rt.modelFor(spec.role),
    thinkingLevel: rt.config.llm.reasoning ? "medium" : "off",
    tools: allowedTools,
    customTools: [...extraTools, submitTool],
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  let invalidSubmissions = 0;
  let gaveUp = false;
  const maxInvalid = spec.maxInvalidSubmissions ?? 4;
  const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
    if (e.type === "tool_execution_start") emit({ type: "tool_start", role: spec.role, toolName: e.toolName, args: e.args });
    else if (e.type === "tool_execution_end") {
      // Pi validates arguments against the schema before execute(); both kinds of rejection surface here.
      if (e.toolName === SUBMIT_TOOL_NAME && e.isError) {
        invalidSubmissions++;
        // A model that keeps resubmitting a rejected answer would loop forever (submit_result stays
        // allowed past the tool budget so agents can always finish). End the session instead.
        if (invalidSubmissions >= maxInvalid && !gaveUp) {
          gaveUp = true;
          void session.abort();
        }
      }
      const error = e.isError ? toolResultText(e.result).slice(0, 500) : "";
      emit({ type: "tool_end", role: spec.role, toolName: e.toolName, isError: e.isError, ...(error ? { error: redact(error, rt.knownSecrets) } : {}) });
    }
    else if (e.type === "message_end" && e.message.role === "assistant") {
      const text = e.message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
      if (text.trim()) emit({ type: "assistant_text", role: spec.role, text: redact(text, rt.knownSecrets) });
      const u = e.message.usage;
      if (u) {
        emit({
          type: "turn",
          role: spec.role,
          stopReason: String(e.message.stopReason ?? "unknown"),
          contextTokens: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0),
          outputTokens: u.output ?? 0,
          contextWindow: rt.config.llm.contextWindow,
        });
      }
    }
  });
  const onAbort = () => void session.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let reasks = 0;
  const usage = (): AgentUsage => {
    const s = session.getSessionStats();
    return {
      inputTokens: s.tokens.input,
      outputTokens: s.tokens.output,
      toolCalls: s.toolCalls,
      durationMs: Date.now() - started,
      invalidSubmissions,
      reasks,
    };
  };
  const sessionFile = () => session.getSessionStats().sessionFile;

  // Pi records provider failures (HTTP 4xx/5xx, network) as an assistant message with stopReason "error"
  // instead of throwing. Those are infrastructure failures, not model behaviour: never re-ask on them.
  const providerError = (): string | undefined => {
    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "error") return undefined;
    return redact(last.errorMessage ?? "provider request failed (no error message)", rt.knownSecrets);
  };

  try {
    await session.prompt(input.prompt);
    const maxReasks = opts.submitReasks ?? 2;
    let error = providerError();
    while (capture.value === undefined && !error && !gaveUp && reasks < maxReasks && !input.signal?.aborted) {
      reasks++;
      emit({ type: "reask", role: spec.role, attempt: reasks });
      await session.prompt(REASK);
      error = providerError();
    }
    if (input.signal?.aborted) return { ok: false, reason: "aborted", usage: usage(), sessionFile: sessionFile() };
    if (capture.value === undefined && gaveUp) {
      return { ok: false, reason: "no_result", error: `gave up after ${invalidSubmissions} rejected submissions`, usage: usage(), sessionFile: sessionFile() };
    }
    if (capture.value === undefined && error) {
      return { ok: false, reason: "error", error, errorKind: classifyProviderError(error), usage: usage(), sessionFile: sessionFile() };
    }
    if (capture.value === undefined) return { ok: false, reason: "no_result", usage: usage(), sessionFile: sessionFile() };
    return { ok: true, value: capture.value, usage: usage(), sessionFile: sessionFile() };
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : String(err), rt.knownSecrets);
    if (input.signal?.aborted) return { ok: false, reason: "aborted", error: message, usage: usage(), sessionFile: sessionFile() };
    return { ok: false, reason: "error", error: message, errorKind: classifyProviderError(message), usage: usage(), sessionFile: sessionFile() };
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    session.dispose();
  }
}
