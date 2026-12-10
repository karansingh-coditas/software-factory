/**
 * run_check: lets an agent run one of the repository's discovered checks by name. It cannot run arbitrary
 * commands — the command text comes from repo-intel, not from the model.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DiscoveredCommand } from "@factory/repo-intel";
import { passed, runCommand } from "@factory/validation";

export const RUN_CHECK_TOOL_NAME = "run_check";

interface CheckDetails {
  kind: string;
  exitCode: number | null;
  timedOut: boolean;
}

export function createRunCheckTool(opts: {
  workspaceDir: string;
  commands: DiscoveredCommand[];
  timeoutMs: number;
  knownSecrets: readonly string[];
  onRun?: (kind: string, ok: boolean) => void;
}) {
  const kinds = opts.commands.filter((c) => c.kind !== "install").map((c) => c.kind);
  const available = kinds.length ? kinds : ["test"];
  return defineTool({
    name: RUN_CHECK_TOOL_NAME,
    label: "Run check",
    description: `Run one of the repository's checks and see its result. Available: ${kinds.length ? kinds.join(", ") : "none"}.`,
    promptSnippet: "Run a repository check (build/typecheck/lint/test) and see the output",
    parameters: Type.Object({ kind: Type.String({ enum: available, description: `One of: ${available.join(", ")}` }) }),
    executionMode: "sequential",
    async execute(_id, params): Promise<{ content: { type: "text"; text: string }[]; details: CheckDetails; isError?: boolean }> {
      const cmd = opts.commands.find((c) => c.kind === params.kind);
      if (!cmd) {
        return { content: [{ type: "text", text: `No "${params.kind}" check exists in this repository.` }], details: { kind: params.kind, exitCode: null, timedOut: false }, isError: true };
      }
      const r = await runCommand(cmd, { cwd: opts.workspaceDir, timeoutMs: opts.timeoutMs, knownSecrets: opts.knownSecrets, tailChars: 4000 });
      const ok = passed(r);
      opts.onRun?.(params.kind, ok);
      const status = r.timedOut ? `TIMED OUT after ${Math.round(r.durationMs / 1000)}s` : ok ? "PASSED" : `FAILED (exit ${r.exitCode})`;
      return {
        content: [{ type: "text", text: `\`${cmd.command}\` ${status}\n\n${r.outputTail || "(no output)"}` }],
        details: { kind: params.kind, exitCode: r.exitCode, timedOut: r.timedOut },
      };
    },
  });
}
