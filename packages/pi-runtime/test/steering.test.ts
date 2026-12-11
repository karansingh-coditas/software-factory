import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "typebox";
import { loadConfig } from "@factory/config";
import { createFactoryPiRuntime, invokeAgent, type AgentEvent, type AgentSpec, type SteeringChannel } from "../src/index.ts";
import { startMockLlm, textOf, type MockLlm, type MockTurn, type RecordedRequest } from "./mock-llm.ts";

const Output = Type.Object({ greeting: Type.String({ minLength: 1 }) });
const spec: AgentSpec<typeof Output> = {
  role: "implementer",
  systemPrompt: "You are the Test Agent. Read hello.txt and submit its greeting.",
  tools: ["read"],
  outputSchema: Output,
  submitDescription: "Submit the greeting.",
};

let mock: MockLlm | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

/** A channel the test can push messages into at any moment, like a user typing. */
function channel() {
  let deliver: ((t: string) => void) | undefined;
  const early: string[] = [];
  const ch: SteeringChannel = {
    attach(d) {
      deliver = d;
      for (const t of early) d(t);
      return () => (deliver = undefined);
    },
  };
  return { ch, send: (t: string) => (deliver ? deliver(t) : early.push(t)) };
}

const userTexts = (r: RecordedRequest) => r.body.messages.filter((m) => m.role === "user").map((m) => textOf(m.content));

async function setup(script: (req: RecordedRequest, i: number) => MockTurn) {
  mock = await startMockLlm(script);
  const root = mkdtempSync(join(tmpdir(), "sf-steer-"));
  const ws = join(root, "ws");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(ws);
  writeFileSync(join(ws, "hello.txt"), "hello world\n");
  const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: mock.baseUrl, LLM_API_KEY: "sk-steer-test-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: join(root, "home"), LLM_RETRY_MAX: "0" }));
  return { rt, ws };
}

describe("invokeAgent steering (mid-run change requests)", { timeout: 60_000 }, () => {
  it("delivers a message sent while the agent works after its current tool call, before its next model call", async () => {
    const { ch, send } = channel();
    const { rt, ws } = await setup((req, i) => {
      if (i === 0) {
        send("CHANGE: shout it");
        return { toolCalls: [{ name: "read", args: { path: "hello.txt" } }] };
      }
      return { toolCalls: [{ name: "submit_result", args: { greeting: userTexts(req).some((t) => t.includes("CHANGE: shout it")) ? "HELLO WORLD" : "hello world" } }] };
    });
    const events: AgentEvent[] = [];
    const out = await invokeAgent(rt, spec, { prompt: "Do it.", workspaceDir: ws, steering: ch }, { onEvent: (e) => events.push(e) });

    expect(out).toMatchObject({ ok: true, value: { greeting: "HELLO WORLD" }, steered: ["CHANGE: shout it"] });
    expect(mock!.requests).toHaveLength(2); // delivered inside the run: no extra prompt needed
    expect(events.some((e) => e.type === "steered")).toBe(true);
  });

  it("re-prompts when a message arrives as the agent submits, and returns the result that accounts for it", async () => {
    const { ch, send } = channel();
    const { rt, ws } = await setup((req, i) => {
      if (i === 0) return { toolCalls: [{ name: "read", args: { path: "hello.txt" } }] };
      if (i === 1) {
        send("CHANGE: shout it");
        return { toolCalls: [{ name: "submit_result", args: { greeting: "hello world" } }] };
      }
      return { toolCalls: [{ name: "submit_result", args: { greeting: userTexts(req).some((t) => t.includes("CHANGE: shout it")) ? "HELLO WORLD" : "still lower" } }] };
    });
    const out = await invokeAgent(rt, spec, { prompt: "Do it.", workspaceDir: ws, steering: ch });

    expect(out).toMatchObject({ ok: true, value: { greeting: "HELLO WORLD" }, steered: ["CHANGE: shout it"] });
    // The model saw the change exactly once, whichever way it was delivered.
    const last = mock!.requests.at(-1)!;
    expect(userTexts(last).filter((t) => t.includes("CHANGE: shout it"))).toHaveLength(1);
  });

  it("keeps the earlier result when the agent does not resubmit after a late message", async () => {
    const { ch, send } = channel();
    const { rt, ws } = await setup((_req, i) => {
      if (i === 0) {
        send("CHANGE: never mind");
        return { toolCalls: [{ name: "submit_result", args: { greeting: "hello world" } }] };
      }
      return { text: "Noted, nothing to change." };
    });
    const out = await invokeAgent(rt, spec, { prompt: "Do it.", workspaceDir: ws, steering: ch }, { submitReasks: 1 });
    expect(out).toMatchObject({ ok: true, value: { greeting: "hello world" }, steered: ["CHANGE: never mind"] });
  });

  it("sends a message that arrived before the session was streaming", async () => {
    const { ch, send } = channel();
    send("CHANGE: early");
    const { rt, ws } = await setup((req) => ({ toolCalls: [{ name: "submit_result", args: { greeting: userTexts(req).some((t) => t.includes("CHANGE: early")) ? "early" : "missed" } }] }));
    const out = await invokeAgent(rt, spec, { prompt: "Do it.", workspaceDir: ws, steering: ch });
    expect(out).toMatchObject({ ok: true, value: { greeting: "early" }, steered: ["CHANGE: early"] });
  });
});
