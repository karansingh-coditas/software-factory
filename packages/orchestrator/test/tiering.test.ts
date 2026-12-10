import { describe, expect, it } from "vitest";
import type { TaskBrief } from "@factory/core";
import { maxTier, reviewPasses, tierFloor } from "../src/run.ts";

const brief = (n: number, text = "do a thing"): TaskBrief => ({
  summary: text,
  taskType: "feature",
  requirements: Array.from({ length: n }, (_, i) => ({ id: `R${i + 1}`, text, source: "user" as const })),
  assumptions: [],
  questions: [],
  tier: "S",
  tierSignals: [],
  outOfScope: [],
});

describe("tiering", () => {
  it("keeps small tasks at S, however many requirements Triage enumerates", () => {
    expect(tierFloor(brief(2)).tier).toBe("S");
    expect(tierFloor(brief(3), { files: 2 }).tier).toBe("S");
    expect(tierFloor(brief(9)).tier).toBe("S"); // examples listed as requirements are not scope
  });

  it("raises the floor on scope and risk signals", () => {
    expect(tierFloor(brief(1), { files: 3 }).tier).toBe("M");
    expect(tierFloor(brief(1), { newFiles: 1 }).tier).toBe("M");
    expect(tierFloor(brief(1), { files: 6 }).tier).toBe("L");
    expect(tierFloor(brief(1, "add a database migration for orders")).tier).toBe("L");
  });

  it("is not fooled by ordinary words in requirements (regression: 'requires no authentication' → L)", () => {
    const b = brief(3, "the endpoint requires no authentication and returns the API schema version");
    expect(tierFloor({ ...b, summary: "Add a public GET /api/version endpoint" }).tier).toBe("S");
  });

  it("takes the higher of triage and floor", () => {
    expect(maxTier("S", "M")).toBe("M");
    expect(maxTier("L", "M")).toBe("L");
  });

  it("sizes review effort by tier", () => {
    expect(reviewPasses("S")).toEqual(["combined"]);
    expect(reviewPasses("M")).toEqual(["requirements", "correctness", "tests"]);
    expect(reviewPasses("XL")).toHaveLength(4);
  });
});
