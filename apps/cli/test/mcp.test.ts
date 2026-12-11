/** MCP servers connected by the user reach the agents of a run (only the roles they are given to). */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { McpStore } from "@factory/config";
import { runTask } from "@factory/orchestrator";
import { BRIEF, FIX_EDIT, TASK, closeMock, harness, parse, setup, submit, unit } from "./harness.ts";

afterEach(closeMock);

const SERVER = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../packages/pi-runtime/test/fixtures/mcp-test-server.mjs");

describe("MCP servers in a run", { timeout: 120_000 }, () => {
  it("lets the implementer look things up in a connected server; reviewers do not get it by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-mcp-run-"));
    const mcpFile = join(dir, "mcp.json");
    const callLog = join(dir, "calls.jsonl");
    new McpStore(mcpFile).put("docs", { command: process.execPath, args: [SERVER], env: { MCP_CALL_LOG: callLog }, description: "Documentation of the libraries this project uses" });

    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role !== "implementer") return undefined;
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "mcp__docs__lookup_docs", args: { library: "slugify" } }] };
      if (c.toolResults.length === 1) return { toolCalls: [{ name: "edit", args: FIX_EDIT }] };
      return unit(["src/strings.js"]);
    }, "node-strings", [], { FACTORY_MCP_CONFIG: mcpFile });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    const convs = harness.mock!.requests.map(parse);
    const impl = convs.find((c) => c.role === "implementer")!;
    expect(impl.req.body.tools?.map((t) => t.function.name)).toContain("mcp__docs__lookup_docs");
    expect(impl.lastUser).toMatch(/External tools \(MCP servers connected by the user\)[\s\S]*- docs \(tools named mcp__docs__…\): Documentation of the libraries/);
    // The implementer used it, and saw the answer.
    expect(readFileSync(callLog, "utf8")).toContain('"lookup_docs"');
    expect(convs.some((c) => c.role === "implementer" && c.toolResults.some((t) => t.includes("DOCS-MARKER-slugify")))).toBe(true);
    // Reviewers are not among the default agents of a server.
    for (const c of convs.filter((x) => x.role === "reviewer")) {
      expect(c.req.body.tools?.map((t) => t.function.name).some((n) => n.startsWith("mcp__"))).toBe(false);
      expect(c.lastUser).not.toContain("External tools");
    }
    expect(s.events.some((e) => e.type === "agent" && e.event.type === "tool_start" && e.event.toolName === "mcp__docs__lookup_docs")).toBe(true);
  });
});
