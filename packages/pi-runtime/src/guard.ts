/**
 * Guard extension: applies ToolPolicy to every tool call and redacts secrets from every tool result.
 * Registered as an inline Pi extension factory, so it loads even though file-based extensions are off.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkToolCall, type ToolPolicy } from "./policy.ts";
import { redact } from "./redact.ts";

export interface GuardEvent {
  kind: "blocked";
  toolName: string;
  reason: string;
  input: Record<string, unknown>;
}

export interface GuardOptions {
  policy: ToolPolicy;
  knownSecrets: readonly string[];
  onEvent?: (e: GuardEvent) => void;
  /** Hard cap on tool calls per invocation; beyond it calls are blocked and the run is asked to stop. */
  maxToolCalls: number;
}

export function createGuardExtension(opts: GuardOptions) {
  return (pi: ExtensionAPI) => {
    let calls = 0;

    pi.on("tool_call", async (event) => {
      const input = (event.input ?? {}) as Record<string, unknown>;
      // Submitting the result is how an agent finishes: never counted, never blocked by the budget.
      if (event.toolName !== "submit_result") {
        calls++;
        if (calls > opts.maxToolCalls) {
          const reason = `Tool call budget (${opts.maxToolCalls}) exhausted. Call submit_result now with what you have.`;
          opts.onEvent?.({ kind: "blocked", toolName: event.toolName, reason, input });
          return { block: true, reason };
        }
      }
      const decision = checkToolCall(opts.policy, event.toolName, input);
      if (!decision.allow) {
        opts.onEvent?.({ kind: "blocked", toolName: event.toolName, reason: decision.reason, input });
        return { block: true, reason: decision.reason };
      }
      return undefined;
    });

    pi.on("tool_result", async (event) => {
      let changed = false;
      const content = event.content.map((c) => {
        if (c.type !== "text") return c;
        const text = redact(c.text, opts.knownSecrets);
        if (text !== c.text) changed = true;
        return { ...c, text };
      });
      return changed ? { content } : undefined;
    });
  };
}
