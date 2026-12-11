import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Plan, TaskBrief } from "@factory/core";
import { createRunCheckTool, normalizeFindings, singleUnitPlan, validatePlan } from "../src/index.ts";

const brief: TaskBrief = {
  summary: "Add cancellation",
  taskType: "feature",
  requirements: [{ id: "R1", text: "cancel", source: "user" }, { id: "R2", text: "release stock", source: "user" }],
  assumptions: [],
  questions: [],
  tier: "moderate",
  tierSignals: [],
  outOfScope: [],
};

function ws(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-ag-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/a.js"), "");
  writeFileSync(join(dir, "src/b.js"), "");
  return dir;
}

const unit = (id: string, over: Partial<Plan["units"][number]> = {}): Plan["units"][number] => ({
  id, title: id, intent: id, targetFiles: ["src/a.js"], newFiles: [], dependsOn: [], requirementIds: ["R1", "R2"],
  acceptanceCriteria: [{ id: "AC1", text: "works", check: "test" }], ...over,
});

describe("validatePlan", () => {
  it("accepts a well-formed plan", () => {
    expect(validatePlan({ approach: "x", risks: [], units: [unit("U1"), unit("U2", { dependsOn: ["U1"], targetFiles: ["src/b.js"], newFiles: ["src/c.js"] })] }, brief, ws(), 5)).toEqual([]);
  });

  it("reports every structural problem with an actionable message", () => {
    const problems = validatePlan(
      {
        approach: "x",
        risks: [],
        units: [
          unit("U1", { dependsOn: ["U2"], targetFiles: ["nope.js"], requirementIds: ["R1", "R9"] }),
          unit("U1", { targetFiles: [], newFiles: ["src/a.js"], requirementIds: [] }),
        ],
      },
      brief,
      ws(),
      1,
    ).join("\n");
    expect(problems).toMatch(/at most 1 units/);
    expect(problems).toMatch(/ids must be unique/);
    expect(problems).toMatch(/U1 depends on U2, which is not an earlier unit/);
    expect(problems).toMatch(/targetFile "nope.js" does not exist/);
    expect(problems).toMatch(/newFile "src\/a.js" already exists/);
    expect(problems).toMatch(/Requirements not assigned to any unit: R2/);
    expect(problems).toMatch(/Unknown requirement ids: R9/);
  });

  it("allows targeting a file that an earlier unit creates", () => {
    const plan = { approach: "x", risks: [], units: [unit("U1", { targetFiles: [], newFiles: ["src/new.js"] }), unit("U2", { targetFiles: ["src/new.js"], dependsOn: ["U1"] })] };
    expect(validatePlan(plan, brief, ws(), 5)).toEqual([]);
  });

  it("builds a single-unit plan for a routine task without an LLM", () => {
    const p = singleUnitPlan(brief, ["src/a.js"]);
    expect(p.units).toHaveLength(1);
    expect(p.units[0]).toMatchObject({ id: "U1", targetFiles: ["src/a.js"], requirementIds: ["R1", "R2"] });
  });
});

describe("normalizeFindings", () => {
  it("downgrades blocking/major findings without a valid file, keeps the rest", () => {
    const dir = ws();
    const out = normalizeFindings(dir, {
      findings: [
        { concern: "correctness", severity: "blocking", file: "src/a.js", line: 3, problem: "real bug", suggestedFix: "fix" },
        { concern: "correctness", severity: "blocking", problem: "vague worry", suggestedFix: "?" },
        { concern: "tests", severity: "major", file: "src/ghost.js", problem: "hallucinated file", suggestedFix: "?" },
        { concern: "conventions", severity: "nit", problem: "style", suggestedFix: "?" },
      ],
      coverage: [],
    }, []);
    expect(out.map((f) => `${f.severity}:${f.problem.split(" (")[0]}`)).toEqual(["blocking:real bug", "minor:vague worry", "minor:hallucinated file", "nit:style"]);
  });

  it("turns uncovered requirements into findings even if the reviewer filed none", () => {
    const out = normalizeFindings(ws(), {
      findings: [],
      coverage: [
        { requirementId: "R1", status: "covered", evidence: "a.js" },
        { requirementId: "R2", status: "missing", evidence: "stock is never released" },
        { requirementId: "R3", status: "partial", evidence: "only one path" },
      ],
    }, []);
    expect(out.map((f) => `${f.severity}:${f.requirementId}`)).toEqual(["blocking:R2", "major:R3"]);
  });
});

describe("createRunCheckTool", () => {
  it("runs sequentially: baseline checks swap the working tree, so no other tool may run alongside", () => {
    // pi-agent-core runs a tool batch one at a time when any call in it is sequential.
    const tool = createRunCheckTool({ workspaceDir: tmpdir(), commands: [], timeoutMs: 1000, knownSecrets: [] });
    expect(tool.executionMode).toBe("sequential");
  });
});
