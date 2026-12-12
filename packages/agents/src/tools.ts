/**
 * run_check: lets an agent run one of the repository's discovered checks by id ("test", or
 * "backend:test" in a monorepo). It cannot run arbitrary commands — the command text comes from
 * repo-intel, not from the model. Results say whether a failure already existed before the change,
 * so agents do not waste attempts "fixing" failures they did not cause.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DiscoveredCommand } from "@factory/repo-intel";
import { passed, runCommand, type CommandResult, type Sandbox } from "@factory/validation";

export const RUN_CHECK_TOOL_NAME = "run_check";

interface CheckDetails {
  id: string;
  exitCode: number | null;
  timedOut: boolean;
  failedBeforeChange: boolean;
}

export function createRunCheckTool(opts: {
  workspaceDir: string;
  commands: DiscoveredCommand[];
  timeoutMs: number;
  knownSecrets: readonly string[];
  /** Did this check already fail before the change? Asked only when it fails now. */
  failedBeforeChange?: (cmd: DiscoveredCommand) => Promise<boolean>;
  /** Wraps the check's execution (e.g. to watch files it rewrites); default: just run it. */
  wrap?: (run: () => Promise<CommandResult>) => Promise<CommandResult>;
  onRun?: (id: string, ok: boolean) => void;
  /** Where the check runs (container or hardened host) and the tool dir it may use. */
  exec?: { sandbox?: Sandbox; toolDir: string; signal?: AbortSignal };
}) {
  const checks = opts.commands.filter((c) => c.kind !== "install");
  const ids = checks.map((c) => c.id);
  const available = ids.length ? ids : ["test"];
  const describe = checks.map((c) => `${c.id}${c.cwd ? ` (in ${c.cwd}/)` : ""}`).join(", ") || "none";
  return defineTool({
    name: RUN_CHECK_TOOL_NAME,
    label: "Run check",
    description: `Run one of the repository's checks and see its result. Available: ${describe}.`,
    promptSnippet: "Run a repository check (build/typecheck/lint/test) and see the output",
    // A plain string (not an enum) on purpose: models often drop the project prefix ("test" for
    // "web:test"); the tool resolves unambiguous kinds itself and explains the valid ids otherwise.
    parameters: Type.Object({ kind: Type.String({ description: `Check id, one of: ${available.join(", ")}` }) }),
    executionMode: "sequential",
    async execute(_id, params, signal): Promise<{ content: { type: "text"; text: string }[]; details: CheckDetails; isError?: boolean }> {
      // Accept a bare kind ("test") when it is unambiguous, since models often drop the project prefix.
      const cmd = checks.find((c) => c.id === params.kind) ?? (checks.filter((c) => c.kind === params.kind).length === 1 ? checks.find((c) => c.kind === params.kind) : undefined);
      if (!cmd) {
        return {
          content: [{ type: "text", text: `No "${params.kind}" check exists. Available: ${describe}.` }],
          details: { id: params.kind, exitCode: null, timedOut: false, failedBeforeChange: false },
          isError: true,
        };
      }
      // Killed when the run is cancelled or the agent's session is aborted (interrupt).
      const signals = [opts.exec?.signal, signal].filter((s): s is AbortSignal => !!s);
      const run = () => runCommand(cmd, { cwd: opts.workspaceDir, timeoutMs: opts.timeoutMs, knownSecrets: opts.knownSecrets, tailChars: 4000, ...opts.exec, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) });
      const r = await (opts.wrap ? opts.wrap(run) : run());
      const ok = passed(r);
      opts.onRun?.(cmd.id, ok);
      const failedBeforeChange = !ok && !!opts.failedBeforeChange && (await opts.failedBeforeChange(cmd));
      const status = r.aborted ? "STOPPED (cancelled)" : r.timedOut ? `TIMED OUT after ${Math.round(r.durationMs / 1000)}s` : ok ? "PASSED" : `FAILED (exit ${r.exitCode})`;
      const note = !ok && failedBeforeChange
        ? "\n\nNOTE: this check ALREADY FAILED before your change (baseline). Fix only failures your change caused; do not try to repair unrelated, pre-existing failures."
        : "";
      return {
        content: [{ type: "text", text: `\`${cmd.command}\`${cmd.cwd ? ` (in ${cmd.cwd}/)` : ""} ${status}${note}\n\n${r.outputTail || "(no output)"}` }],
        details: { id: cmd.id, exitCode: r.exitCode, timedOut: r.timedOut, failedBeforeChange },
      };
    },
  });
}
