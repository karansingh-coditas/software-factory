import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@factory/config";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { startMockLlm, textOf, type MockLlm, type MockTurn, type RecordedRequest } from "../../../packages/pi-runtime/test/mock-llm.ts";
import { qualifyModel } from "../src/qualify.ts";

function systemOf(req: RecordedRequest): string {
  return req.body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("");
}

/** A scripted "competent model": decides its next move from the conversation so far. */
function oracle(req: RecordedRequest): MockTurn {
  const msgs = req.body.messages;
  const system = systemOf(req);
  const toolResults = msgs.filter((m) => m.role === "tool").map((m) => textOf(m.content));
  const submit = (args: unknown): MockTurn => ({ toolCalls: [{ name: "submit_result", args }] });

  if (system.includes("connectivity check")) {
    if (toolResults.length === 0) return { toolCalls: [{ name: "read", args: { path: "token.txt" } }] };
    return submit({ token: toolResults[0]!.trim() });
  }
  if (system.includes("Classify commit")) return submit({ type: "fix" });
  if (system.includes("Triage")) {
    return submit({
      summary: "Add --version flag", taskType: "feature",
      requirements: [{ id: "R1", text: "Print version and exit 0", source: "user" }],
      assumptions: [], questions: [], tier: "routine", tierSignals: ["single flag"], outOfScope: [],
    });
  }
  if (system.includes("Explorer")) {
    if (toolResults.length === 0) return { toolCalls: [{ name: "read", args: { path: "config/settings.ini" } }] };
    const port = Number(/port = (\d+)/.exec(toolResults.join("\n"))?.[1]);
    return submit({ port, file: "config/settings.ini" });
  }
  if (system.includes("Implementer")) {
    if (toolResults.length === 0) return { toolCalls: [{ name: "read", args: { path: "src/cart.ts" } }] };
    if (toolResults.length === 1) {
      return { toolCalls: [{ name: "edit", args: { path: "src/cart.ts", edits: [{ oldText: "sum += item.price;", newText: "sum += item.price * item.qty;" }] } }] };
    }
    return submit({ filesChanged: ["src/cart.ts"], summary: "multiply by qty" });
  }
  return { text: "unknown probe" };
}

const QUOTA_429 = { httpStatus: 429, error: "You exceeded your current quota, please check your plan and billing details." };

let mock: MockLlm | undefined;
afterEach(async () => { await mock?.close(); mock = undefined; });

async function runtime(m: MockLlm) {
  const home = mkdtempSync(join(tmpdir(), "sf-q-"));
  // Pi's own retries off: these tests exercise the factory's handling, and must not sleep.
  return createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: m.baseUrl, LLM_API_KEY: "k".repeat(20), LLM_MODEL_ID: "m", FACTORY_HOME: home, LLM_RETRY_MAX: "0" }));
}

describe("qualifyModel", () => {
  it("qualifies a model that behaves correctly on every probe", async () => {
    mock = await startMockLlm(oracle);
    const profile = await qualifyModel(await runtime(mock), { trials: 1 });
    for (const p of profile.probes) expect(p.passRate, `${p.id}: ${p.trials[0]?.detail}`).toBe(1);
    expect(profile.status).toBe("qualified");
    expect(profile.recommendations).toEqual([]);
  });

  it("stops at preflight with the real provider error and a fix hint", async () => {
    mock = await startMockLlm(() => ({ httpStatus: 400, error: 'Invalid JSON payload received. Unknown name "store"' }));
    await expect(qualifyModel(await runtime(mock), { trials: 3 })).rejects.toThrow(/endpoint check failed[\s\S]*Unknown name .*store[\s\S]*LLM_COMPAT_SUPPORTS_STORE=false/);
    expect(mock.requests).toHaveLength(1);
  });

  it("catches errors that only appear on the follow-up turn (Gemini thought signatures)", async () => {
    mock = await startMockLlm((req, i) =>
      i === 0
        ? { toolCalls: [{ name: "read", args: { path: "token.txt" } }] }
        : { httpStatus: 400, error: "Function call is missing a thought_signature in functionCall parts." },
    );
    await expect(qualifyModel(await runtime(mock), { trials: 3 })).rejects.toThrow(/thought_signature[\s\S]*LLM_API=google-generative-ai/);
    expect(mock.requests).toHaveLength(2);
  });

  it("waits out a rate limit and retries the trial instead of failing the model", async () => {
    let limited = false;
    mock = await startMockLlm((req) => {
      if (systemOf(req).includes("Classify commit") && !limited) {
        limited = true;
        return QUOTA_429;
      }
      return oracle(req);
    });
    const logs: string[] = [];
    const profile = await qualifyModel(await runtime(mock), { trials: 1, probeIds: ["classify-strict"], rateLimitWaitMs: 0, onProgress: (m) => logs.push(m) });
    expect(profile.status).toBe("qualified");
    expect(profile.probes[0]!.trials[0]).toMatchObject({ passed: true, rateLimitRetries: 1 });
    expect(logs.join("\n")).toMatch(/rate limited; waiting/);
  });

  it("reports inconclusive, not a model failure, when trials are lost to rate limits", async () => {
    mock = await startMockLlm((req) => (systemOf(req).includes("Classify commit") ? QUOTA_429 : oracle(req)));
    const profile = await qualifyModel(await runtime(mock), { trials: 2, probeIds: ["classify-strict"], rateLimitWaitMs: 0, rateLimitRetries: 1 });
    expect(profile.status).toBe("inconclusive");
    expect(profile.probes[0]).toMatchObject({ completedTrials: 0 });
    expect(profile.probes[0]!.trials.every((t) => t.infra === "rate_limit")).toBe(true);
    expect(profile.recommendations.join(" ")).toMatch(/lost to rate limits/);
  });

  it("fails a model that only answers in prose", async () => {
    mock = await startMockLlm((req) => (systemOf(req).includes("connectivity check") ? oracle(req) : { text: "I think the answer is 42." }));
    const profile = await qualifyModel(await runtime(mock), { trials: 1, probeIds: ["classify-strict"] });
    expect(profile.status).toBe("not_qualified");
    expect(profile.recommendations.join(" ")).toMatch(/JSON-in-text fallback/);
  });
});
