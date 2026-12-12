/**
 * MCP servers API (the "MCP servers" page): list, add (form or pasted Claude Code JSON), change agents /
 * tools / enabled, remove, test the connection, and OAuth sign-in. Secrets never leave the server:
 * views mask stored values, and the UI sends KEEP_SECRET for a value it did not change.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_MCP_AGENTS, DEFAULT_MCP_DENY, KEEP_SECRET, maskSpec, MCP_AGENT_ROLES, McpConfigError, type McpServerSpec } from "@factory/config";
import { loginMcpServer, testMcpServer, type FactoryPiRuntime, type McpTestResult } from "@factory/pi-runtime";
import type { McpOverview, McpServerView } from "./api.ts";
import { HttpError } from "./manager.ts";

type Status = McpTestResult & { at: string };

/** Hide the machine-specific project location: paths under the project root show as root_project_dir/… */
function displayPath(file: string): string {
  const rel = relative(process.cwd(), resolve(file));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return file;
  return `root_project_dir/${rel.split(sep).join("/")}`;
}

export function createMcpApi(rt: FactoryPiRuntime) {
  const status = new Map<string, Status>();
  const signingIn = new Set<string>();

  const view = (name: string, spec: McpServerSpec, problem?: string): McpServerView => {
    const remote = !!spec.url;
    const hasAuthHeader = Object.keys(spec.headers ?? {}).some((h) => h.toLowerCase() === "authorization");
    const st = status.get(name);
    return {
      name,
      kind: remote ? "remote" : "local",
      target: remote ? spec.url! : [spec.command, ...(spec.args ?? [])].join(" "),
      spec: maskSpec(spec),
      enabled: spec.enabled !== false,
      agents: spec.agents ?? DEFAULT_MCP_AGENTS,
      allow: spec.tools?.allow?.length ? spec.tools.allow : ["*"],
      deny: spec.tools?.deny ?? DEFAULT_MCP_DENY,
      ...(spec.description ? { description: spec.description } : {}),
      oauth: remote && !hasAuthHeader,
      signingIn: signingIn.has(name),
      ...(st ? { status: st } : {}),
      ...(problem ? { problem } : {}),
    };
  };

  const overview = (): McpOverview => {
    const { errors } = rt.mcp.all();
    const problemOf = (name: string) => errors.find((e) => e.includes(`"${name}"`));
    return {
      configPath: displayPath(rt.mcp.store.file),
      canEncrypt: rt.mcp.store.canEncrypt,
      roles: [...MCP_AGENT_ROLES],
      defaultAgents: DEFAULT_MCP_AGENTS,
      defaultDeny: DEFAULT_MCP_DENY,
      keepSecret: KEEP_SECRET,
      servers: rt.mcp.store.list().map(({ name, spec }) => view(name, spec, problemOf(name))),
    };
  };

  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof McpConfigError) throw new HttpError(400, e.message);
      throw e;
    }
  };
  const exists = (name: string) => {
    if (!rt.mcp.store.get(name)) throw new HttpError(404, `No MCP server "${name}"`);
  };

  const test = async (name: string): Promise<Status> => {
    const r = { ...(await testMcpServer(rt, name)), at: new Date().toISOString() };
    status.set(name, r);
    return r;
  };

  /** Returns undefined when the route is not an MCP route. */
  return async function handle(method: string, parts: string[], body: () => Promise<Record<string, unknown>>): Promise<{ status: number; body: unknown } | undefined> {
    if (parts[0] !== "mcp") return undefined;
    const name = parts[1] === "servers" ? decodeURIComponent(parts[2] ?? "") : "";
    const action = parts[3];
    const route = `${method} /${parts[0]}${parts[1] ? `/${parts[1]}` : ""}${parts[2] ? "/:name" : ""}${action ? `/${action}` : ""}`;
    switch (route) {
      case "GET /mcp":
        return { status: 200, body: overview() };
      case "POST /mcp/import": {
        const b = await body();
        if (typeof b.json !== "string" || !b.json.trim()) throw new HttpError(400, '"json" is required');
        const names = guard(() => rt.mcp.store.importJson(b.json as string, typeof b.name === "string" && b.name.trim() ? b.name.trim() : undefined));
        for (const n of names) status.delete(n);
        return { status: 201, body: { names, overview: overview() } };
      }
      case "PUT /mcp/servers/:name": {
        const b = await body();
        if (!b.spec || typeof b.spec !== "object") throw new HttpError(400, '"spec" is required');
        guard(() => rt.mcp.store.put(name, b.spec as McpServerSpec));
        status.delete(name);
        return { status: 200, body: overview() };
      }
      case "PATCH /mcp/servers/:name": {
        exists(name);
        const b = await body();
        const change: Pick<McpServerSpec, "agents" | "enabled" | "tools"> = {};
        if (b.enabled !== undefined) change.enabled = b.enabled === true;
        if (b.agents !== undefined) change.agents = b.agents as string[];
        if (b.tools !== undefined) change.tools = b.tools as McpServerSpec["tools"];
        guard(() => rt.mcp.store.patch(name, change));
        return { status: 200, body: overview() };
      }
      case "DELETE /mcp/servers/:name": {
        exists(name);
        rt.mcp.store.remove(name);
        status.delete(name);
        return { status: 200, body: overview() };
      }
      case "POST /mcp/servers/:name/test": {
        exists(name);
        await test(name);
        return { status: 200, body: overview() };
      }
      case "POST /mcp/servers/:name/login": {
        exists(name);
        if (signingIn.has(name)) throw new HttpError(409, `Sign-in for "${name}" is already in progress; finish it in the browser window that opened.`);
        signingIn.add(name);
        const { url, done } = loginMcpServer(rt, name);
        // When sign-in finishes, check the connection so the page shows the result.
        // Never rejects into the void (that would crash the server), and always clears the in-progress flag.
        const failed = (error: string) => status.set(name, { ok: false, state: "needs-auth", tools: [], error, at: new Date().toISOString() });
        void done
          .then(async (r) => {
            signingIn.delete(name);
            if (r.ok) await test(name);
            else failed(`Sign-in did not complete: ${r.output.split("\n").filter(Boolean).at(-1) ?? "no output"}`);
          })
          .catch((e: unknown) => failed(`Sign-in failed: ${e instanceof Error ? e.message : String(e)}`))
          .finally(() => signingIn.delete(name));
        let timer: NodeJS.Timeout | undefined;
        const authorizationUrl = await Promise.race([url, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 15_000)))]);
        clearTimeout(timer);
        return { status: 202, body: { ...(authorizationUrl ? { url: authorizationUrl } : {}), overview: overview() } };
      }
      default:
        throw new HttpError(404, `No route ${method} /api/${parts.join("/")}`);
    }
  };
}
