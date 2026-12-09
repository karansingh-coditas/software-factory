/**
 * Scripted OpenAI-compatible chat-completions server for deterministic agent tests.
 * Each incoming request is answered by the next scripted turn; requests are recorded for assertions.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type MockTurn =
  | { text: string }
  | { toolCalls: { name: string; args: unknown }[] }
  | { httpStatus: number; error: string };

export interface RecordedRequest {
  headers: IncomingHttpHeaders;
  body: {
    model: string;
    stream?: boolean;
    messages: { role: string; content: unknown; tool_call_id?: string }[];
    tools?: { function: { name: string } }[];
    [k: string]: unknown;
  };
}

export interface MockLlm {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startMockLlm(script: MockTurn[] | ((req: RecordedRequest, i: number) => MockTurn)): Promise<MockLlm> {
  const requests: RecordedRequest[] = [];
  let callSeq = 0;

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rec: RecordedRequest = { headers: req.headers, body: JSON.parse(raw || "{}") };
      requests.push(rec);
      const i = requests.length - 1;
      const turn = typeof script === "function" ? script(rec, i) : script[i];
      if (!turn) {
        res.writeHead(500).end(JSON.stringify({ error: { message: `mock script exhausted at request ${i}` } }));
        return;
      }

      if ("httpStatus" in turn) {
        res.writeHead(turn.httpStatus, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: turn.error } }));
        return;
      }

      const base = { id: `chatcmpl-${i}`, object: "chat.completion.chunk", created: 0, model: rec.body.model };
      const chunks: unknown[] = [];
      if ("text" in turn) {
        chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: turn.text }, finish_reason: null }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } else {
        const tool_calls = turn.toolCalls.map((tc, idx) => ({
          index: idx,
          id: `call_${++callSeq}`,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        }));
        chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls }, finish_reason: null }] });
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      }
      chunks.push({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });

      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** Flatten a chat message's content to text for assertions. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === "object" && c && "text" in c ? String(c.text) : "")).join("");
  return "";
}
