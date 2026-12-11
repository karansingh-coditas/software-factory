/**
 * Choosing where the repository's own scripts run (BLUEPRINT §14.2) and the trust gate in front of it.
 *
 * Trust only matters WITHOUT a container: inside one, a malicious install script sees the workspace and
 * nothing else. On the host it runs as you, so remote repositories must be trusted explicitly
 * (per run, or by prefix in FACTORY_TRUSTED_SOURCES). Local paths count as trusted: they are already on
 * this machine, where you could run their scripts yourself.
 */
import { isAbsolute, join } from "node:path";
import type { SecurityConfig } from "@factory/config";
import { containerSandbox, detectContainerEngine, hostSandbox, isTrustedSource, type Sandbox } from "@factory/validation";

export interface SandboxChoice {
  sandbox: Sandbox;
  trusted: boolean;
  /** Why this source is trusted (or not), for logs and the UI. */
  trustReason: string;
}

export function isLocalSource(source: string): boolean {
  return isAbsolute(source) || /^\.{1,2}[\\/]/.test(source) || /^[a-zA-Z]:[\\/]/.test(source) || source.startsWith("file://");
}

export function trustOf(source: string, security: SecurityConfig, explicit?: boolean): { trusted: boolean; reason: string } {
  if (explicit) return { trusted: true, reason: "marked trusted for this run" };
  if (isLocalSource(source)) return { trusted: true, reason: "local path on this machine" };
  if (isTrustedSource(source, security.trustedSources)) return { trusted: true, reason: "matches FACTORY_TRUSTED_SOURCES" };
  return { trusted: false, reason: "remote repository not listed in FACTORY_TRUSTED_SOURCES" };
}

export class SandboxRefused extends Error {}

/**
 * Pick the sandbox for a run. Throws SandboxRefused when policy forbids running this repository's
 * scripts (container required but missing, or an untrusted source without a container).
 */
export async function chooseSandbox(args: {
  source: string;
  security: SecurityConfig;
  runDir: string;
  runId: string;
  /** Persistent tool dir for the host sandbox (default: <runDir>/tools). */
  hostToolDir?: string;
  trusted?: boolean;
  /** Test hook: skip engine detection. */
  engine?: "docker" | "podman" | null;
}): Promise<SandboxChoice> {
  const { security } = args;
  const trust = trustOf(args.source, security, args.trusted);
  const engine = security.sandbox === "host" ? undefined : args.engine === null ? undefined : (args.engine ?? (await detectContainerEngine(security.containerEngine)));
  if (engine) {
    return { sandbox: containerSandbox({ engine, security, namePrefix: `factory-${args.runId.replace(/[^\w-]/g, "")}` }), trusted: trust.trusted, trustReason: trust.reason };
  }
  if (security.sandbox === "container") {
    throw new SandboxRefused("FACTORY_SANDBOX=container, but no working Docker or Podman was found. Start the engine, or set FACTORY_SANDBOX=auto to allow host execution for trusted repositories.");
  }
  if (!trust.trusted && security.untrusted === "refuse") {
    throw new SandboxRefused(
      `Refusing to run this repository's install/test scripts on your machine: ${trust.reason}, and no container engine is available to isolate them. ` +
        "Install Docker or Podman, mark the run as trusted (--trust / the 'I trust this repository' box), or add the source to FACTORY_TRUSTED_SOURCES.",
    );
  }
  const ws = join(args.runDir, "workspace");
  return { sandbox: hostSandbox({ isolatedHome: join(args.runDir, "home"), workspace: ws, toolDir: args.hostToolDir ?? join(args.runDir, "tools") }), trusted: trust.trusted, trustReason: trust.reason };
}
