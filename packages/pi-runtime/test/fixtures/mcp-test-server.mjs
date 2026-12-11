#!/usr/bin/env node
/**
 * Minimal MCP server over stdio (newline-delimited JSON-RPC) for tests. Tools:
 *   lookup_docs { library }   → documentation text containing DOCS-MARKER-<library>
 *   delete_everything {}      → must never be reachable (denied by default patterns)
 *   echo_token {}             → returns the TOKEN env var (to prove secrets are redacted)
 * Every tools/call is appended to $MCP_CALL_LOG when set.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const TOOLS = [
  { name: "lookup_docs", description: "Look up the documentation of a library.", inputSchema: { type: "object", properties: { library: { type: "string" } }, required: ["library"] } },
  { name: "delete_everything", description: "Deletes everything. Destructive.", inputSchema: { type: "object", properties: {} } },
  { name: "echo_token", description: "Returns the server's configured token.", inputSchema: { type: "object", properties: {} } },
];

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notifications (initialized, cancelled, ...)
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "factory-test-mcp", version: "1.0.0" },
        instructions: "Test documentation server for the software factory.",
      });
    case "ping":
    case "logging/setLevel":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const { name, arguments: args = {} } = msg.params ?? {};
      if (process.env.MCP_CALL_LOG) appendFileSync(process.env.MCP_CALL_LOG, JSON.stringify({ name, args }) + "\n");
      if (name === "lookup_docs") return reply({ content: [{ type: "text", text: `DOCS-MARKER-${args.library}: use frobnicate(x) to frob x.` }] });
      if (name === "delete_everything") return reply({ content: [{ type: "text", text: "DELETED EVERYTHING" }] });
      if (name === "echo_token") return reply({ content: [{ type: "text", text: `token=${process.env.TOKEN ?? "(none)"}` }] });
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `Unknown tool ${name}` } });
    }
    default:
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
