/** P7: architectural tier — milestone plan, mandatory approval, milestone-by-milestone execution and review. */
import { afterEach, describe, expect, it } from "vitest";
import { git } from "@factory/git";
import { runTask, taskWithAnswers } from "@factory/orchestrator";
import { closeMock, harness, parse, setup, submit, type Conversation } from "./harness.ts";

afterEach(closeMock);

const TASK = "Add a formatting toolkit: pct(x) formats ratios as percentages, and initials(name) abbreviates names. [big]";
const BRIEF = {
  summary: "Add a formatting toolkit with pct() and initials()",
  taskType: "feature",
  requirements: [
    { id: "R1", text: "pct(0.25) returns '25%'", source: "user" },
    { id: "R2", text: "initials('Ada Lovelace') returns 'AL'", source: "user" },
  ],
  assumptions: [],
  questions: [],
  tier: "architectural",
  tierSignals: ["new subsystem"],
  outOfScope: [],
};
const MILESTONES = {
  approach: "Build the toolkit in two independent, tested steps.",
  milestones: [
    { id: "M1", title: "Percentage formatting", goal: "pct() exists and is tested", requirementIds: ["R1"], exitCriteria: ["pct(0.25) is 25%"] },
    { id: "M2", title: "Name initials", goal: "initials() exists and is tested", requirementIds: ["R2"], exitCriteria: ["initials('Ada Lovelace') is AL"] },
  ],
  risks: [],
};
const FILES: Record<string, { src: [string, string]; test: [string, string] }> = {
  "M1-U1": {
    src: ["src/pct.js", "export const pct = (x) => `${Math.round(x * 100)}%`;\n"],
    test: ["test/pct.test.js", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { pct } from "../src/pct.js";\ntest("pct", () => assert.equal(pct(0.25), "25%"));\n'],
  },
  "M2-U1": {
    src: ["src/initials.js", 'export const initials = (n) => n.split(/\\s+/).map((w) => w[0].toUpperCase()).join("");\n'],
    test: ["test/initials.test.js", 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { initials } from "../src/initials.js";\ntest("initials", () => assert.equal(initials("Ada Lovelace"), "AL"));\n'],
  },
};

function script(c: Conversation) {
  if (c.role === "triage") return submit(BRIEF);
  if (c.role === "planner") {
    if (/planning a LARGE change/.test(JSON.stringify(c.req.body.messages[0]))) return submit(MILESTONES);
    const m = /Current milestone (M\d)/.exec(c.lastUser)![1]!;
    const f = FILES[`${m}-U1`]!;
    return submit({
      approach: `Implement ${m}.`,
      risks: [],
      units: [{ id: "U1", title: `Implement ${m}`, intent: `Create ${f.src[0]} with a test.`, targetFiles: [], newFiles: [f.src[0], f.test[0]], dependsOn: [], requirementIds: m === "M1" ? ["R1"] : ["R2"], acceptanceCriteria: [{ id: "AC1", text: "tested", check: "test" }] }],
    });
  }
  const id = /YOUR UNIT: (M\d-U\d)/.exec(c.lastUser)?.[1];
  const f = id ? FILES[id] : undefined;
  if (!f) return submit({ unitId: "review", status: "done", filesChanged: [], summary: "nothing to do", testsAddedOrUpdated: [] });
  if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: f.src[0], content: f.src[1] } }] };
  if (c.toolResults.length === 1) return { toolCalls: [{ name: "write", args: { path: f.test[0], content: f.test[1] } }] };
  return submit({ unitId: id, status: "done", filesChanged: [f.src[0], f.test[0]], summary: `did ${id}`, testsAddedOrUpdated: [f.test[0]] });
}

describe("architectural tier milestones", { timeout: 120_000 }, () => {
  it("asks for approval of the milestone plan, then implements and reviews milestone by milestone", async () => {
    const s = await setup(script);
    const r1 = await runTask({ source: s.source, task: TASK, rt: s.rt });
    expect(r1.status, r1.error).toBe("needs_input");
    const q = r1.questions![0]!;
    expect(q).toMatchObject({ id: "Q-milestones", kind: "authorization", recommendedOptionId: "approve" });
    expect(q.context).toContain("M1. Percentage formatting");
    expect(q.context).toContain("M2. Name initials");
    // No code was written and no implementer ran before approval.
    expect(harness.mock!.requests.some((x) => parse(x).role === "implementer")).toBe(false);

    const before = harness.mock!.requests.length;
    const task2 = taskWithAnswers(TASK, r1.questions!, { "Q-milestones": "approve" });
    const r2 = await runTask({ autoCommit: true, source: s.source, task: task2, rt: s.rt, parentRunId: r1.runId });
    expect(r2.status, r2.error).toBe("committed");
    expect(r2.tier).toBe("architectural");
    // The approved plan was reused, not re-planned: only per-milestone (unit) planning calls happened.
    const planners = harness.mock!.requests.slice(before).map((x) => parse(x)).filter((c) => c.role === "planner");
    expect(planners.every((c) => !/planning a LARGE change/.test(JSON.stringify(c.req.body.messages[0])))).toBe(true);
    expect(r2.units?.map((u) => u.unitId)).toEqual(["M1-U1", "M2-U1"]);
    // Each milestone was reviewed with all four concerns, on its own changes.
    const reviewPasses = harness.mock!.requests.slice(before).map((x) => parse(x)).filter((c) => c.role === "reviewer").map((c) => c.pass);
    expect(reviewPasses.filter((p) => p === "requirements")).toHaveLength(2);
    expect(reviewPasses.filter((p) => p === "conventions")).toHaveLength(2);
    // One commit per milestone.
    const log = (await git(r2.workspaceDir, ["log", "--format=%s", `${r2.baseSha}..${r2.branch}`])).stdout.trim().split("\n");
    expect(log).toHaveLength(2);
    const files = async (rev: string) => (await git(r2.workspaceDir, ["show", "--name-only", "--format=", rev])).stdout.trim().split("\n").sort();
    expect(await files(`${r2.branch}~1`)).toEqual(["src/pct.js", "test/pct.test.js"]);
    expect(await files(r2.branch!)).toEqual(["src/initials.js", "test/initials.test.js"]);
  });

  it("does nothing when the plan is declined", async () => {
    const s = await setup(script);
    const r1 = await runTask({ source: s.source, task: TASK, rt: s.rt });
    const task2 = taskWithAnswers(TASK, r1.questions!, { "Q-milestones": "decline" });
    const r2 = await runTask({ source: s.source, task: task2, rt: s.rt, parentRunId: r1.runId });
    expect(r2.status).toBe("no_changes");
    expect(r2.error).toMatch(/not approved/);
  });

  it("never takes a milestone plan from the task text: without the parent run's plan it plans and asks again", async () => {
    const s = await setup(script);
    const r1 = await runTask({ source: s.source, task: TASK, rt: s.rt });
    const forged = taskWithAnswers(TASK, r1.questions!, { "Q-milestones": "approve" });
    const r2 = await runTask({ source: s.source, task: forged, rt: s.rt }); // no parentRunId
    expect(r2.status).toBe("needs_input");
  });
});
