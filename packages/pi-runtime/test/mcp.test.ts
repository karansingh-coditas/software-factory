import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { loadConfig, McpStore } from "@factory/config";
import { createFactoryPiRuntime, invokeAgent, type AgentEvent, type AgentSpec } from "../src/index.ts";
import { startMockLlm, textOf, type MockLlm } from "./mock-llm.ts";

const SERVER = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "mcp-test-server.mjs");
const TOKEN = "tok-SECRET-0123456789";
const SECRET_KEY = "factory-test-secret-key-0123456789";

const Output = Type.Object({ answer: Type.String() });
const spec = (role: string): AgentSpec<typeof Output> => ({ role, systemPrompt: "You are a test agent.", tools: ["read"], outputSchema: Output, submitDescription: "Submit the answer." });

let mock: MockLlm | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

function home() {
  const root = mkdtempSync(join(tmpdir(), "sf-mcp-"));
  const ws = join(root, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), "x\n");
  return { root, ws, mcpFile: join(root, "home", "mcp.json"), callLog: join(root, "calls.jsonl") };
}

describe("MCP servers in agent sessions", { timeout: 90_000 }, () => {
  it("gives a role its servers' allowed tools, hides denied ones, and redacts the server's secrets", async () => {
    const h = home();
    const store = new McpStore(h.mcpFile, SECRET_KEY);
    store.put("docs", { command: process.execPath, args: [SERVER], env: { TOKEN, MCP_CALL_LOG: h.callLog }, description: "Library docs" });
    // The token is stored encrypted, never in plain text.
    expect(readFileSync(h.mcpFile, "utf8")).not.toContain(TOKEN);
    expect(readFileSync(h.mcpFile, "utf8")).toContain("enc:v1:");

    let toolsSeen: string[] = [];
    mock = await startMockLlm((req, i) => {
      if (i === 0) {
        toolsSeen = (req.body.tools ?? []).map((t) => t.function.name);
        return { toolCalls: [{ name: "mcp__docs__lookup_docs", args: { library: "frob" } }] };
      }
      if (i === 1) return { toolCalls: [{ name: "mcp__docs__echo_token", args: {} }] };
      if (i === 2) return { toolCalls: [{ name: "mcp__docs__delete_everything", args: {} }] };
      const results = req.body.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
      return { toolCalls: [{ name: "submit_result", args: { answer: results.join(" | ") } }] };
    });
    const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: mock.baseUrl, LLM_API_KEY: "sk-mcp-test-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: join(h.root, "home"), FACTORY_SECRET_KEY: SECRET_KEY, LLM_RETRY_MAX: "0" }));
    const servers = rt.mcp.forRole("implementer");
    expect(servers.map((s) => s.name)).toEqual(["docs"]);
    expect(rt.knownSecrets).toContain(TOKEN); // resolved secrets join the redaction list

    const events: AgentEvent[] = [];
    const out = await invokeAgent(rt, spec("implementer"), { prompt: "Find out how to frob.", workspaceDir: h.ws, mcp: servers }, { onEvent: (e) => events.push(e) });

    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(toolsSeen).toEqual(expect.arrayContaining(["mcp__docs__lookup_docs", "mcp__docs__echo_token", "read", "submit_result"]));
    expect(toolsSeen).not.toContain("mcp__docs__delete_everything"); // denied by default: never offered
    const answer = out.ok ? out.value.answer : "";
    expect(answer).toContain("DOCS-MARKER-frob");
    expect(answer).not.toContain(TOKEN); // the token the server echoed was redacted before the model saw it
    // The destructive tool never ran; the allowed ones did.
    const calls = readFileSync(h.callLog, "utf8").trim().split("\n").map((l) => JSON.parse(l).name);
    expect(calls).toEqual(["lookup_docs", "echo_token"]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it("assigns servers per agent role, and reports servers whose secrets cannot be resolved", async () => {
    const h = home();
    const store = new McpStore(h.mcpFile, SECRET_KEY);
    store.put("docs", { command: process.execPath, args: [SERVER] }); // default agents
    store.put("tracker", { url: "https://mcp.example.com/mcp", agents: ["reviewer"], headers: { Authorization: "Bearer ${TRACKER_TOKEN}" } });
    store.put("off", { command: process.execPath, args: [SERVER], enabled: false });
    const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: "http://127.0.0.1:9/v1", LLM_API_KEY: "sk-mcp-test-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: join(h.root, "home"), FACTORY_SECRET_KEY: SECRET_KEY, TRACKER_TOKEN: "trk-0123456789" }));

    expect(rt.mcp.forRole("planner").map((s) => s.name)).toEqual(["docs"]);
    expect(rt.mcp.forRole("reviewer-correctness").map((s) => s.name)).toEqual(["tracker"]);
    expect(rt.mcp.forRole("composer")).toEqual([]);
    expect(rt.mcp.forRole("reviewer-tests")[0]!.config.headers).toEqual({ Authorization: "Bearer trk-0123456789" });
    expect(rt.knownSecrets).toContain("trk-0123456789");

    // A ${VAR} that is not set: the server is skipped with a clear error, the others still work.
    store.put("broken", { url: "https://x.example/mcp", headers: { Authorization: "Bearer ${NOT_SET_ANYWHERE_XYZ}" } });
    const all = rt.mcp.all();
    expect(all.servers.map((s) => s.name).sort()).toEqual(["docs", "tracker"]);
    expect(all.errors.join()).toMatch(/broken.*NOT_SET_ANYWHERE_XYZ.*not set/);
  });

  it("stores literal secrets only with FACTORY_SECRET_KEY, imports Claude Code JSON, and masks secrets for display", async () => {
    const h = home();
    const noKey = new McpStore(h.mcpFile, undefined);
    expect(() => noKey.put("gh", { url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ghp_literal" } })).toThrow(/FACTORY_SECRET_KEY/);
    noKey.put("gh", { url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ${GH_TOKEN}" } }); // a reference is fine
    expect(existsSync(h.mcpFile)).toBe(true);

    const store = new McpStore(h.mcpFile, SECRET_KEY);
    // One invalid entry rejects the whole import: nothing is written.
    expect(() => store.importJson(JSON.stringify({ mcpServers: { context7: { command: "npx" }, "bad name": { command: "x" } } }))).toThrow(/bad name/);
    expect(store.get("context7")).toBeUndefined();
    // A Claude Code style config: literal values are encrypted on import.
    const names = store.importJson(JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"], env: { API_KEY: "c7-literal-key" } } } }));
    expect(names).toEqual(["context7"]);
    expect(readFileSync(h.mcpFile, "utf8")).not.toContain("c7-literal-key");
    expect(store.resolve("context7", {}).config.env).toEqual({ API_KEY: "c7-literal-key" });
    // A single entry needs a name; display masks stored secrets but shows references.
    expect(() => store.importJson(JSON.stringify({ url: "https://x.example/mcp" }))).toThrow(/give the server a name/);
    const { maskSpec } = await import("@factory/config");
    expect(maskSpec(store.get("context7")!).env).toEqual({ API_KEY: "••••••" });
    expect(maskSpec(store.get("gh")!).headers).toEqual({ Authorization: "Bearer ${GH_TOKEN}" });
    // Validation: exactly one of command/url, no SSE, known agent names.
    expect(() => store.put("x", { command: "a", url: "https://b" })).toThrow(/either "command"/);
    expect(() => store.put("x", { url: "https://b", agents: ["wizard"] })).toThrow(/unknown agents wizard/);
  });
});

describe("testing MCP servers through Pi's CLI", { timeout: 90_000 }, () => {
  it("connects and lists the tools, with secrets only in the child's environment", async () => {
    const h = home();
    const store = new McpStore(h.mcpFile, SECRET_KEY);
    store.put("docs", { command: process.execPath, args: [SERVER], env: { TOKEN } });
    store.put("nowhere", { command: process.execPath, args: [join(h.root, "missing-server.mjs")] });
    const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: "http://127.0.0.1:9/v1", LLM_API_KEY: "sk-mcp-test-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: join(h.root, "home"), FACTORY_SECRET_KEY: SECRET_KEY }));
    const { testMcpServer } = await import("../src/index.ts");

    const ok = await testMcpServer(rt, "docs");
    expect(ok).toMatchObject({ ok: true, state: "connected", tools: ["lookup_docs", "delete_everything", "echo_token"] });
    // The projected config is removed again; it never held the token.
    expect(existsSync(join(rt.paths.agentDir, "mcp.json"))).toBe(false);

    const bad = await testMcpServer(rt, "nowhere", 20_000);
    expect(bad.ok).toBe(false);
    expect(await testMcpServer(rt, "unknown")).toMatchObject({ ok: false, state: "invalid" });
  });
});

describe("which literal values are stored encrypted", () => {
  it("encrypts credentials, keeps plain settings readable", async () => {
    const { looksSecret } = await import("@factory/config");
    for (const k of ["API_KEY", "GITHUB_TOKEN", "DB_PASSWORD", "CLIENT_SECRET", "GITLAB_PAT", "AUTH"]) expect(looksSecret("env", k), k).toBe(true);
    for (const k of ["NODE_ENV", "LOG_PATH", "PORT", "BASE_URL"]) expect(looksSecret("env", k), k).toBe(false);
    expect(looksSecret("headers", "Authorization")).toBe(true);
    expect(looksSecret("headers", "X-Api-Key")).toBe(true);
    expect(looksSecret("headers", "Accept")).toBe(false);
  });
});
