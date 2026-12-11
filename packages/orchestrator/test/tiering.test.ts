import { describe, expect, it } from "vitest";
import type { TaskBrief } from "@factory/core";
import { maxTier, reviewPasses, tierFloor } from "../src/run.ts";

const brief = (n: number, text = "do a thing"): TaskBrief => ({
  summary: text,
  taskType: "feature",
  requirements: Array.from({ length: n }, (_, i) => ({ id: `R${i + 1}`, text, source: "user" as const })),
  assumptions: [],
  questions: [],
  tier: "routine",
  tierSignals: [],
  outOfScope: [],
});

describe("tiering", () => {
  it("keeps small tasks at the lowest floor, however many requirements Triage enumerates", () => {
    expect(tierFloor(brief(2)).tier).toBe("trivial");
    expect(tierFloor(brief(3), { files: 2 }).tier).toBe("trivial");
    expect(tierFloor(brief(9)).tier).toBe("trivial"); // examples listed as requirements are not scope
  });

  it("raises the floor on scope and risk signals", () => {
    expect(tierFloor(brief(1), { files: 3 }).tier).toBe("moderate");
    expect(tierFloor(brief(1), { newFiles: 1 }).tier).toBe("moderate");
    expect(tierFloor(brief(1), { files: 6 }).tier).toBe("complex");
    expect(tierFloor(brief(1, "add a database migration for orders")).tier).toBe("complex");
  });

  it("is not fooled by ordinary words in requirements (regression: 'requires no authentication' → complex)", () => {
    const b = brief(3, "the endpoint requires no authentication and returns the API schema version");
    expect(tierFloor({ ...b, summary: "Add a public GET /api/version endpoint" }).tier).toBe("trivial");
  });

  it("takes the higher of triage and floor", () => {
    expect(maxTier("routine", "moderate")).toBe("moderate");
    expect(maxTier("complex", "moderate")).toBe("complex");
  });

  it("sizes review effort by tier", () => {
    expect(reviewPasses("routine")).toEqual(["combined"]);
    expect(reviewPasses("moderate")).toEqual(["requirements", "correctness", "tests"]);
    expect(reviewPasses("architectural")).toHaveLength(4);
  });
});

describe("tier names", () => {
  it("reads tiers stored by runs from before the rename", async () => {
    const { normalizeTier, TIER_INFO } = await import("@factory/core");
    expect(["S", "M", "L", "XL", "moderate", "bogus", 3].map(normalizeTier)).toEqual(["routine", "moderate", "complex", "architectural", "moderate", undefined, undefined]);
    expect(TIER_INFO.complex.description).toMatch(/data migrations/);
  });
});
