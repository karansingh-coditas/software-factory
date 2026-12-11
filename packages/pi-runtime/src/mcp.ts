/**
 * MCP for agent sessions: which servers a role gets, and how they are handed to Pi.
 *
 * Pi's MCP extension is given the factory's server list directly (loadConfig), so it never reads an
 * mcp.json itself and a repository can never add servers. Tool reach is enforced twice: Pi hides denied
 * tools (toolExposure "hidden") and declares allowed ones directly (small models do best with plain,
 * declared tools), and the guard only lets `mcp__<server>__…` calls through for this session's servers,
 * never a denied name.
 */
import { createMcpExtension, type McpServerEntry } from "@earendil-works/pi-coding-agent";
import { McpStore, roleMatches, type ResolvedMcpServer } from "@factory/config";
import type { FactoryPiRuntime } from "./runtime.ts";

/** `mcp__<server>` with Pi's sanitising (everything but [A-Za-z0-9_] becomes `_`). */
export const mcpNamespace = (server: string) => `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}`;
/** A tool-name pattern on a server's raw tool names, as a pattern on Pi tool names. */
const qualified = (server: string, pattern: string) => `${mcpNamespace(server)}__${pattern.replace(/[^A-Za-z0-9_*]/g, "_")}`;

export interface SessionMcp {
  servers: ResolvedMcpServer[];
}

/** Tool patterns the guard allows / denies for these servers. */
export function mcpToolPatterns(servers: readonly ResolvedMcpServer[]): { allow: string[]; deny: string[] } {
  return {
    allow: servers.flatMap((s) => s.allow.map((p) => qualified(s.name, p))),
    deny: servers.flatMap((s) => s.deny.map((p) => qualified(s.name, p))),
  };
}

/** Pi server entries: denied patterns hidden, allowed ones declared directly, everything else hidden. */
export function piMcpEntries(servers: readonly ResolvedMcpServer[]): McpServerEntry[] {
  return servers.map((s) => {
    const toolExposure: Record<string, string> = {};
    // Among patterns the first match wins: deny first.
    for (const p of s.deny) toolExposure[p] = "hidden";
    for (const p of s.allow) if (!(p in toolExposure)) toolExposure[p] = "direct";
    return {
      name: s.name,
      source: "factory",
      scope: "global",
      config: { ...s.config, exposure: "hidden", toolExposure } as McpServerEntry["config"],
    };
  });
}

/** Pi's MCP extension, fed exactly these servers. */
export function factoryMcpExtension(servers: readonly ResolvedMcpServer[], opts: { startupWaitMs?: number } = {}) {
  const entries = piMcpEntries(servers);
  return createMcpExtension({
    loadConfig: () => ({ servers: entries, errors: [], autoEnableCodemode: false }),
    startupWaitMs: opts.startupWaitMs ?? 20_000,
  });
}

/**
 * The factory's MCP servers, resolved once per change of the config file. Resolved secrets are added
 * to the runtime's redaction list.
 */
export class McpRegistry {
  private cache: { key: string; servers: ResolvedMcpServer[]; errors: string[] } | undefined;
  readonly store: McpStore;

  constructor(private readonly rt: Pick<FactoryPiRuntime, "config" | "knownSecrets">) {
    this.store = new McpStore(rt.config.mcpConfigPath, rt.config.secretKey);
  }

  /** Enabled servers (secrets resolved) and the problems of servers that could not be resolved. */
  all(): { servers: ResolvedMcpServer[]; errors: string[] } {
    let key = "";
    try {
      // Content, not mtime: edits within one clock tick must not be missed.
      key = JSON.stringify(this.store.list());
    } catch (e) {
      return { servers: [], errors: [(e as Error).message] };
    }
    if (this.cache?.key !== key) {
      const r = this.store.resolveAll(this.rt.config.envVars ?? {});
      const known = this.rt.knownSecrets as string[];
      for (const s of r.servers.flatMap((x) => x.secrets)) if (!known.includes(s)) known.push(s);
      this.cache = { key, ...r };
    }
    return { servers: this.cache.servers, errors: this.cache.errors };
  }

  /** Servers a role may use (e.g. "reviewer-tests" gets servers given to "reviewer"). */
  forRole(role: string): ResolvedMcpServer[] {
    return this.all().servers.filter((s) => roleMatches(s.agents, role));
  }
}
