/**
 * `factory mcp …`: connect MCP servers for the factory's agents, like `claude mcp …`:
 *
 *   factory mcp list
 *   factory mcp add <name> [options] -- <command> [args...]     local (stdio) server
 *   factory mcp add <name> [options] --url <url>                remote (streamable HTTP) server
 *       -e, --server-env KEY=value   env var for the server (repeatable; ${VAR} reads .env)
 *       -H, --header "Name: value"   HTTP header (repeatable)
 *       --agents a,b,...             agents that use it (default: triage, explorer, planner, replanner, implementer)
 *       --allow p1,p2 / --deny p1,p2 tool name patterns
 *       --description "..."          what it offers (shown to agents)
 *   factory mcp add-json <name> '<json>'     one entry, or '{"mcpServers": {...}}' with name "-"
 *   factory mcp remove <name>
 *   factory mcp enable <name> / disable <name>
 *   factory mcp agents <name> <a,b,...>
 *   factory mcp test [<name>]
 *   factory mcp login <name>                 OAuth sign-in in the browser
 */
import { DEFAULT_MCP_AGENTS, DEFAULT_MCP_DENY, maskSpec, matchesPattern, McpConfigError, type McpServerSpec } from "@factory/config";
import { loginMcpServer, testMcpServer, type FactoryPiRuntime } from "@factory/pi-runtime";

export const MCP_USAGE = `usage:
  factory mcp list
  factory mcp add <name> [-e KEY=value]... [--agents a,b] [--description "..."] -- <command> [args...]
  factory mcp add <name> --url <url> [-H "Name: value"]... [--agents a,b] [--description "..."]
  factory mcp add-json <name|-> '<json>'          (paste a Claude Code / Cursor entry or {"mcpServers": {...}})
  factory mcp remove <name> | enable <name> | disable <name>
  factory mcp agents <name> <a,b,...>             agents: triage, explorer, planner, replanner, implementer, analyst, reviewer, composer
  factory mcp test [<name>]                       connect and list the tools
  factory mcp login <name>                        OAuth sign-in (opens the browser)`;

function parseAdd(args: string[]): { name: string; spec: McpServerSpec } {
  const [name, ...rest] = args;
  if (!name) throw new Error(MCP_USAGE);
  const spec: McpServerSpec = {};
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const value = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--") {
      const [command, ...cmdArgs] = rest.slice(i + 1);
      if (!command) throw new Error("give the server's command after --");
      spec.command = command;
      if (cmdArgs.length) spec.args = cmdArgs;
      break;
    } else if (a === "-e" || a === "--server-env") {
      const kv = value();
      const at = kv.indexOf("=");
      if (at <= 0) throw new Error(`${a} takes KEY=value (got "${kv}")`);
      env[kv.slice(0, at)] = kv.slice(at + 1);
    } else if (a === "-H" || a === "--header") {
      const hv = value();
      const at = hv.indexOf(":");
      if (at <= 0) throw new Error(`${a} takes "Name: value" (got "${hv}")`);
      headers[hv.slice(0, at).trim()] = hv.slice(at + 1).trim();
    } else if (a === "--url") spec.url = value();
    else if (a === "--agents") spec.agents = value().split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--allow") spec.tools = { ...spec.tools, allow: value().split(",").map((x) => x.trim()).filter(Boolean) };
    else if (a === "--deny") spec.tools = { ...spec.tools, deny: value().split(",").map((x) => x.trim()).filter(Boolean) };
    else if (a === "--description") spec.description = value();
    else throw new Error(`unknown option ${a}\n${MCP_USAGE}`);
  }
  if (Object.keys(env).length) spec.env = env;
  if (Object.keys(headers).length) spec.headers = headers;
  return { name, spec };
}

export async function cmdMcp(rt: FactoryPiRuntime, args: string[]): Promise<number> {
  const store = rt.mcp.store;
  const [sub, ...rest] = args;
  try {
    switch (sub ?? "list") {
      case "list": {
        const servers = store.list();
        if (!servers.length) {
          console.log(`No MCP servers yet (${store.file}). Add one with \`factory mcp add\`, or on the web UI's MCP page.`);
          return 0;
        }
        const { errors } = rt.mcp.all();
        for (const { name, spec } of servers) {
          const m = maskSpec(spec);
          const target = m.url ?? [m.command, ...(m.args ?? [])].join(" ");
          console.log(`${name}${spec.enabled === false ? "  (disabled)" : ""}\n  ${spec.url ? "remote" : "local "}  ${target}`);
          if (m.env) console.log(`  env      ${Object.entries(m.env).map(([k, v]) => `${k}=${v}`).join(" ")}`);
          if (m.headers) console.log(`  headers  ${Object.entries(m.headers).map(([k, v]) => `${k}: ${v}`).join("; ")}`);
          console.log(`  agents   ${(spec.agents ?? DEFAULT_MCP_AGENTS).join(", ")}`);
          console.log(`  tools    allow ${(spec.tools?.allow ?? ["*"]).join(", ")} · deny ${(spec.tools?.deny ?? DEFAULT_MCP_DENY).join(", ") || "nothing"}`);
          const problem = errors.find((e) => e.includes(`"${name}"`));
          if (problem) console.log(`  ⚠ ${problem}`);
        }
        console.log(`\n${store.file} · test with \`factory mcp test\``);
        return 0;
      }
      case "add": {
        const { name, spec } = parseAdd(rest);
        store.put(name, spec);
        console.log(`Added ${name}. Check it with: factory mcp test ${name}`);
        return 0;
      }
      case "add-json": {
        const [name, json] = rest;
        if (!name || !json) throw new Error(MCP_USAGE);
        const names = store.importJson(json, name === "-" ? undefined : name);
        console.log(`Added ${names.join(", ")}. Check with: factory mcp test`);
        return 0;
      }
      case "remove": {
        if (!rest[0]) throw new Error(MCP_USAGE);
        if (!store.remove(rest[0])) throw new Error(`No MCP server "${rest[0]}"`);
        console.log(`Removed ${rest[0]}.`);
        return 0;
      }
      case "enable":
      case "disable": {
        if (!rest[0]) throw new Error(MCP_USAGE);
        store.patch(rest[0], { enabled: sub === "enable" });
        console.log(`${rest[0]} ${sub}d.`);
        return 0;
      }
      case "agents": {
        const [name, list] = rest;
        if (!name || !list) throw new Error(MCP_USAGE);
        store.patch(name, { agents: list.split(",").map((x) => x.trim()).filter(Boolean) });
        console.log(`${name} is used by: ${list}`);
        return 0;
      }
      case "test": {
        const names = rest[0] ? [rest[0]] : store.list().filter((s) => s.spec.enabled !== false).map((s) => s.name);
        if (!names.length) {
          console.log("No enabled MCP servers to test.");
          return 0;
        }
        let failed = 0;
        for (const n of names) {
          const r = await testMcpServer(rt, n);
          const spec = store.get(n);
          const allow = spec?.tools?.allow?.length ? spec.tools.allow : ["*"];
          const deny = spec?.tools?.deny ?? DEFAULT_MCP_DENY;
          const offered = (t: string) => !deny.some((p) => matchesPattern(t, p)) && allow.some((p) => matchesPattern(t, p));
          if (r.ok) console.log(`✓ ${n}: connected, ${r.tools.length} tool(s): ${r.tools.map((t) => (offered(t) ? t : `${t} (never offered)`)).join(", ")}`);
          else {
            failed++;
            console.log(`✗ ${n}: ${r.state}${r.error ? ` — ${r.error}` : ""}`);
          }
        }
        return failed ? 1 : 0;
      }
      case "login": {
        if (!rest[0]) throw new Error(MCP_USAGE);
        const { url, done } = loginMcpServer(rt, rest[0]);
        void url.then((u) => u && console.log(`Sign in at: ${u}\n(waiting for the browser…)`));
        const r = await done;
        console.log(r.ok ? `Signed in to ${rest[0]}.` : `Sign-in did not complete:\n${r.output}`);
        return r.ok ? 0 : 1;
      }
      default:
        console.error(MCP_USAGE);
        return 2;
    }
  } catch (e) {
    if (e instanceof McpConfigError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
}
