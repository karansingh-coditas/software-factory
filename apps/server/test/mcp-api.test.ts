import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { closeMock, setup } from "../../cli/test/harness.ts";
import type { McpOverview } from "../src/api.ts";
import { RunManager } from "../src/manager.ts";
import { startServer, type FactoryServer } from "../src/server.ts";

const SERVER = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../packages/pi-runtime/test/fixtures/mcp-test-server.mjs");
const TOKEN = "tok-API-0123456789";

let srv: FactoryServer | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
  await closeMock();
});

async function boot() {
  const mcpFile = join(mkdtempSync(join(tmpdir(), "sf-mcp-api-")), "mcp.json");
  const s = await setup(() => undefined, "node-strings", [], { FACTORY_SECRET_KEY: "server-test-secret-key-0123456789", FACTORY_MCP_CONFIG: mcpFile });
  srv = await startServer({ manager: new RunManager(s.rt) });
  const api = async <T = McpOverview>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${srv!.url}/api${path}`, { method, headers: { "x-factory-token": srv!.token, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : undefined) as T };
  };
  return { api, mcpFile };
}

describe("MCP servers API", { timeout: 120_000 }, () => {
  it("adds, masks, tests, re-assigns, keeps secrets on edit, imports and removes servers", async () => {
    const { api, mcpFile } = await boot();
    const empty = await api("GET", "/mcp");
    expect(empty.json).toMatchObject({ servers: [], canEncrypt: true, configPath: mcpFile });
    expect(empty.json.defaultAgents).toEqual(["triage", "explorer", "planner", "replanner", "implementer"]);

    // Add a local server with a token: stored encrypted, shown masked.
    const added = await api("PUT", "/mcp/servers/docs", { spec: { command: process.execPath, args: [SERVER], env: { TOKEN }, description: "Docs" } });
    expect(added.status).toBe(200);
    const docs = added.json.servers.find((s) => s.name === "docs")!;
    expect(docs).toMatchObject({ kind: "local", enabled: true, oauth: false, spec: { env: { TOKEN: "••••••" } } });
    expect(readFileSync(mcpFile, "utf8")).not.toContain(TOKEN);
    expect(JSON.stringify(added.json)).not.toContain(TOKEN);

    // Test: connects through Pi and lists the tools.
    const tested = await api("POST", "/mcp/servers/docs/test");
    expect(tested.json.servers[0]!.status).toMatchObject({ ok: true, state: "connected", tools: ["lookup_docs", "delete_everything", "echo_token"] });

    // Agents and enabled are changed without touching the secret.
    const patched = await api("PATCH", "/mcp/servers/docs", { agents: ["planner", "reviewer"], enabled: false });
    expect(patched.json.servers[0]).toMatchObject({ agents: ["planner", "reviewer"], enabled: false });
    expect((await api("PATCH", "/mcp/servers/docs", { agents: ["wizard"] })).status).toBe(400);

    // Editing with the masked value kept: the stored token survives (the server still tests fine).
    const keep = empty.json.keepSecret;
    await api("PUT", "/mcp/servers/docs", { spec: { command: process.execPath, args: [SERVER], env: { TOKEN: keep }, agents: ["implementer"] } });
    await api("PATCH", "/mcp/servers/docs", { enabled: true });
    expect((await api("POST", "/mcp/servers/docs/test")).json.servers[0]!.status?.ok).toBe(true);

    // Paste a Claude Code config.
    const imported = await api<{ names: string[]; overview: McpOverview }>("POST", "/mcp/import", { json: JSON.stringify({ mcpServers: { remote: { url: "https://mcp.example.com/mcp" } } }) });
    expect(imported.status).toBe(201);
    expect(imported.json.names).toEqual(["remote"]);
    expect(imported.json.overview.servers.find((s) => s.name === "remote")).toMatchObject({ kind: "remote", oauth: true });

    // Bad input and unknown servers.
    expect((await api("PUT", "/mcp/servers/bad%20name", { spec: { command: "x" } })).status).toBe(400);
    expect((await api("PUT", "/mcp/servers/both", { spec: { command: "x", url: "https://y" } })).status).toBe(400);
    expect((await api("POST", "/mcp/import", { json: "{nope" })).status).toBe(400);
    expect((await api("POST", "/mcp/servers/ghost/test")).status).toBe(404);

    const removed = await api("DELETE", "/mcp/servers/docs");
    expect(removed.json.servers.map((s) => s.name)).toEqual(["remote"]);
  });
});
