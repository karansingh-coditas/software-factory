/** P7: new projects from an empty repository (Architect → template → scaffold as U0 → normal pipeline). */
import { afterEach, describe, expect, it } from "vitest";
import { git } from "@factory/git";
import { runTask, taskWithAnswers } from "@factory/orchestrator";
import { closeMock, harness, parse, setup, submit, unit, type Conversation } from "./harness.ts";

afterEach(closeMock);

const TASK = "Create a small Node.js library with slugify(text): lowercase, spaces to hyphens, strip other punctuation.";
const SLUG_BRIEF = {
  summary: "Add slugify(text) to the new Node.js library",
  taskType: "feature",
  requirements: [{ id: "R1", text: "slugify('Hello World!') returns 'hello-world'", source: "user" }],
  assumptions: [],
  questions: [],
  tier: "routine",
  tierSignals: [],
  outOfScope: [],
};
const SLUG_JS = 'export function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9\\s-]/g, "").trim().replace(/\\s+/g, "-");\n}\n';
const SLUG_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slugify.js";\n\ntest("slugify", () => {\n  assert.equal(slugify("Hello World!"), "hello-world");\n});\n';

function implementer(c: Conversation) {
  if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "src/slugify.js", content: SLUG_JS } }] };
  if (c.toolResults.length === 1) return { toolCalls: [{ name: "write", args: { path: "test/slugify.test.js", content: SLUG_TEST } }] };
  return unit(["src/slugify.js", "test/slugify.test.js"]);
}

describe("new project from an empty repository", { timeout: 120_000 }, () => {
  it("scaffolds from the chosen template, validates it, then implements the task on top", async () => {
    let architectSaw = "";
    const s = await setup((c) => {
      if (c.role === "architect") {
        architectSaw = c.lastUser;
        return submit({ template: "node-lib", projectName: "slug-kit", description: "Tiny slug helpers.", rationale: "The task asks for a Node.js library.", stackSpecifiedByUser: true, alternatives: [] });
      }
      if (c.role === "triage") return submit(SLUG_BRIEF);
      return implementer(c);
    }, "empty");
    expect((await git(s.source, ["rev-parse", "--verify", "-q", "HEAD"], { allowFailure: true })).code).not.toBe(0); // truly empty

    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });
    expect(r.status, r.error).toBe("committed");
    expect(architectSaw).toContain("slugify");

    // History: factory root commit (empty tree) → scaffold commit (U0) → task commit, on a factory/ branch only.
    expect(r.branch).toMatch(/^factory\/feature-new-slug-kit/);
    const log = (await git(r.workspaceDir, ["log", "--format=%s", r.branch!])).stdout.trim().split("\n");
    expect(log).toHaveLength(3);
    expect(log[2]).toBe("Initial empty commit");
    expect((await git(r.workspaceDir, ["ls-tree", "-r", "--name-only", `${r.branch}~2`])).stdout.trim()).toBe("");
    const scaffoldFiles = (await git(r.workspaceDir, ["show", "--name-only", "--format=", `${r.branch}~1`])).stdout.trim().split("\n").sort();
    expect(scaffoldFiles).toEqual([".gitignore", "README.md", "package.json", "src/index.js", "test/index.test.js"]);
    const taskFiles = (await git(r.workspaceDir, ["show", "--name-only", "--format=", r.branch!])).stdout.trim().split("\n").sort();
    expect(taskFiles).toEqual(["src/slugify.js", "test/slugify.test.js"]);
    expect(JSON.parse((await git(r.workspaceDir, ["show", `${r.branch}:package.json`])).stdout).name).toBe("slug-kit");
    // The scaffold was validated before task work, and the final change passes the same checks.
    expect(s.events.some((e) => e.type === "info" && /scaffold passes its checks \(test\); recorded as U0/.test(e.message))).toBe(true);
    expect(r.units?.map((u) => u.unitId)).toEqual(["U0", "U1"]);
    expect(r.validation?.ok).toBe(true);
    // Nothing on a default branch, locally or in the source.
    expect((await git(r.workspaceDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])).stdout.trim()).toBe(r.branch);
    expect((await git(s.source, ["for-each-ref", "refs/heads"])).stdout.trim()).toBe("");
  });

  it("asks which stack to use when the task leaves it open, then follows the answer", async () => {
    const OPEN_TASK = "Start a tiny service that answers GET /health.";
    let architectCalls = 0;
    const s = await setup((c) => {
      if (c.role === "architect") {
        architectCalls++;
        const answered = /Answer: Python HTTP API/.test(c.lastUser);
        return submit({
          template: answered ? "python-fastapi" : "node-api",
          projectName: "health-svc",
          description: "Health service.",
          rationale: "Smallest HTTP service.",
          stackSpecifiedByUser: false,
          alternatives: answered ? [] : [{ template: "python-fastapi", why: "If the team works in Python." }],
        });
      }
      return submit(SLUG_BRIEF);
    }, "empty");
    const r1 = await runTask({ source: s.source, task: OPEN_TASK, rt: s.rt });
    expect(r1.status).toBe("needs_input");
    expect(r1.questions?.[0]).toMatchObject({ id: "Q-stack", kind: "decision", recommendedOptionId: "node-api" });
    expect(r1.questions?.[0]?.options.map((o) => o.id)).toEqual(["node-api", "python-fastapi"]);
    expect(r1.branch).toBeUndefined();
    expect(harness.mock!.requests.every((q) => parse(q).role === "architect")).toBe(true); // nothing else ran

    // The answer goes back in the task; the Architect now has a decision and is not asked again.
    const task2 = taskWithAnswers(OPEN_TASK, r1.questions!, { "Q-stack": "python-fastapi" });
    // Stop once the scaffold is written: installing FastAPI would need the network.
    const stop = new AbortController();
    const r2 = await runTask({ source: s.source, task: task2, rt: s.rt, signal: stop.signal, onEvent: (e) => e.type === "stage" && e.stage === "bootstrap" && e.status === "done" && stop.abort() });
    expect(architectCalls).toBe(2);
    expect(r2.status).toBe("cancelled");
    expect(JSON.parse((await import("node:fs")).readFileSync(`${r2.runDir}/artifacts/stack_decision.json`, "utf8")).template).toBe("python-fastapi");
  });
});
