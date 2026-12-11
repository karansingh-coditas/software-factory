import { describe, expect, it } from "vitest";
import { loadConfig } from "@factory/config";
import { toolBudget } from "../src/index.ts";

const base = { LLM_BASE_URL: "http://x", LLM_API_KEY: "k", LLM_MODEL_ID: "m" };

describe("tool-call budgets", () => {
  it("keeps each agent's default when nothing is configured", () => {
    const rt = { config: loadConfig(base) };
    expect(toolBudget(rt, { role: "explorer", maxToolCalls: 16 })).toBe(16);
    expect(toolBudget(rt, { role: "implementer", maxToolCalls: 40 })).toBe(40);
    expect(toolBudget(rt, { role: "custom" })).toBe(40);
  });

  it("overrides per role from FACTORY_MAX_TOOL_CALLS_<ROLE>, including role families", () => {
    const rt = { config: loadConfig({ ...base, FACTORY_MAX_TOOL_CALLS_EXPLORER: "24", FACTORY_MAX_TOOL_CALLS_REVIEWER: "20" }) };
    expect(toolBudget(rt, { role: "explorer", maxToolCalls: 16 })).toBe(24);
    expect(toolBudget(rt, { role: "reviewer-correctness", maxToolCalls: 14 })).toBe(20);
    expect(toolBudget(rt, { role: "triage", maxToolCalls: 16 })).toBe(16);
  });

  it("rejects a budget that is not a whole number of at least 1", () => {
    expect(() => loadConfig({ ...base, FACTORY_MAX_TOOL_CALLS_EXPLORER: "0" })).toThrow(/FACTORY_MAX_TOOL_CALLS_EXPLORER/);
    expect(() => loadConfig({ ...base, FACTORY_MAX_TOOL_CALLS_TRIAGE: "lots" })).toThrow(/FACTORY_MAX_TOOL_CALLS_TRIAGE/);
  });
});
