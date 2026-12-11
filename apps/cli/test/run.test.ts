import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@factory/config";
import { git } from "@factory/git";
import { LessonStore, runTask, type RunEvent } from "@factory/orchestrator";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { passed, runCommand } from "@factory/validation";
import { startMockLlm } from "../../../packages/pi-runtime/test/mock-llm.ts";
import { materializeFixture } from "../src/eval.ts";
import {
  BRIEF, EVAL_ROOT, FIX_EDIT, TASK, closeMock, goodImplementer, harness, hiddenTestsPass, parse, setup, submit, unit,
  type Conversation, type MockTurn,
} from "./harness.ts";

afterEach(closeMock);

describe("runTask (end-to-end against a scripted model)", { timeout: 120_000 }, () => {
  it("clones, triages, implements, validates and commits on a factory branch", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)));
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(r.branch).toMatch(/^factory\/bugfix-strip-leading-and-trailing-hyphens[a-z-]*-[0-9a-f]{6}$/);
    expect(r.branch!.length).toBeLessThanOrEqual("factory/".length + 12 + 1 + 40 + 1 + 6);
    // Message written by the Commit Composer (mocked), with the run trailer added by the factory.
    expect(r.commitMessage).toMatch(/^feat: change c1\n\nBody of C1\.\n\nFactory-Run: \d{8}-\d{6}-[0-9a-f]{6}\n/);
    expect(r.filesChanged).toEqual([{ status: "M", path: "src/strings.js" }]);
    expect(r.validation?.ok).toBe(true);

    // Branch isolation: the clone's main and the source repo are untouched; the commit sits on the factory branch.
    expect((await git(r.workspaceDir, ["rev-parse", "main"])).stdout.trim()).toBe(s.mainBefore);
    expect((await git(s.source, ["rev-parse", "main"])).stdout.trim()).toBe(s.mainBefore);
    expect((await git(r.workspaceDir, ["rev-parse", `${r.branch}~1`])).stdout.trim()).toBe(s.mainBefore);
    expect((await git(r.workspaceDir, ["log", "-1", "--format=%an <%ae>"])).stdout.trim()).toBe("AI Software Factory <factory@localhost>");
    expect((await git(r.workspaceDir, ["status", "--porcelain"])).stdout.trim()).toBe("");

    expect(await hiddenTestsPass(r.workspaceDir)).toBe(true);

    for (const f of ["task_brief.json", "baseline.json", "repo_profile.json", "change.patch", "run_summary.json", "context_pack.json"]) {
      expect(existsSync(join(r.runDir, "artifacts", f)), f).toBe(true);
    }
    expect(readFileSync(join(r.runDir, "events.jsonl"), "utf8")).toContain('"stage":"commit"');
    // The implementer saw the relevant file up front (keyword context selection).
    expect(JSON.parse(readFileSync(join(r.runDir, "artifacts", "context_pack.json"), "utf8")).files[0].path).toBe("src/strings.js");
    expect(s.events.some((e) => e.type === "info" && /agent ran test: pass/.test(e.message))).toBe(true);
  });

  it("feeds new check failures back to the implementer and commits once fixed", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (/passed before/.test(c.lastUser)) {
        // Fix attempt: restore capitalize, then submit.
        if (c.toolResults.length === 0) {
          return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str.toLowerCase();", newText: "return str[0].toUpperCase() + str.slice(1);" }] } }] };
        }
        return unit(["src/strings.js"]);
      }
      // First attempt: fixes slugify but also breaks capitalize (an existing test).
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: FIX_EDIT }] };
      if (c.toolResults.length === 1) {
        return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str[0].toUpperCase() + str.slice(1);", newText: "return str.toLowerCase();" }] } }] };
      }
      return unit(["src/strings.js"]);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(s.events.filter((e) => e.type === "stage" && e.stage === "validate" && e.status === "failed")).toHaveLength(1);
    expect(s.events.some((e) => e.type === "stage" && e.stage === "implement" && e.status === "start" && e.detail === "U1 fix attempt 1")).toBe(true);
    const fixPrompt = harness.mock!.requests.map((q) => parse(q).lastUser).find((u) => /passed before/.test(u) && u.includes("Diagnosis"));
    expect(fixPrompt).toMatch(/capitalize/); // the failing test output reached the model
    expect(await hiddenTestsPass(r.workspaceDir)).toBe(true);
  });

  it("leaves changes uncommitted when checks keep failing", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.toolResults.length === 0 && !/passed before/.test(c.lastUser)) {
        return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str[0].toUpperCase() + str.slice(1);", newText: "return str;" }] } }] };
      }
      return unit(["src/strings.js"]);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, maxFixAttempts: 1, onEvent: s.onEvent });
    expect(r.status).toBe("escalated");
    expect(r.units?.[0]).toMatchObject({ unitId: "U1", status: "failed", attempts: 2 });
    expect(r.commitSha).toBeUndefined();
    expect((await git(r.workspaceDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(s.mainBefore);
  });

  it("stops with needs_input when triage raises a blocking question, before creating a branch", async () => {
    const question = {
      id: "Q1", kind: "decision", context: "Two slug styles exist", question: "Keep unicode letters?", blocking: true,
      options: [{ id: "a", label: "Keep", tradeoffs: "i18n" }, { id: "b", label: "Strip", tradeoffs: "ASCII only" }],
    };
    const s = await setup((c) => (c.role === "triage" ? submit({ ...BRIEF, questions: [question] }) : goodImplementer(c)));
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
    expect(r.status).toBe("needs_input");
    expect(r.questions?.[0]?.question).toBe("Keep unicode letters?");
    expect(r.branch).toBeUndefined();
    expect(harness.mock!.requests.every((q) => parse(q).role === "triage")).toBe(true);
  });

  it("reports no_changes when the implementer changes nothing", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : unit([], "blocked")));
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
    expect(r.status).toBe("no_changes");
  });

  it("explores larger repos first and seeds the implementer's context with the explorer's targets", async () => {
    const vipBrief = { ...BRIEF, summary: "Raise the VIP discount to 10%", requirements: [{ id: "R1", text: "VIP customers get 10% off merchandise", source: "user" }] };
    let explorerAttempts = 0;
    const s = await setup((c) => {
      if (c.role === "triage") return submit(vipBrief);
      if (c.role === "explorer") {
        explorerAttempts++;
        // First answer uses a wrong path; the factory must reject it and the agent corrects itself.
        const target = c.toolResults.length === 0 ? "config.js" : "src/config.js";
        return submit({ targetFiles: [{ path: target, reason: "VIP_DISCOUNT_RATE lives here" }], relatedFiles: [{ path: "src/services/discounts.js", reason: "uses the rate" }], newFiles: [], notes: "Change the constant only." });
      }
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: { path: "src/config.js", edits: [{ oldText: "VIP_DISCOUNT_RATE = 0.01", newText: "VIP_DISCOUNT_RATE = 0.1" }] } }] };
      return unit(["src/config.js"]);
    }, "node-shop");
    const r = await runTask({ autoCommit: true, source: s.source, task: "VIP customers should get 10% off, but they only get 1%.", rt: s.rt, explorer: "always", onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(explorerAttempts).toBe(2);
    expect(s.events.some((e) => e.type === "stage" && e.stage === "explore" && e.status === "done" && e.detail === "targets: src/config.js")).toBe(true);
    const pack = JSON.parse(readFileSync(join(r.runDir, "artifacts", "context_pack.json"), "utf8"));
    expect(pack.files[0]).toMatchObject({ path: "src/config.js", origin: "target" });
    expect(pack.files.map((f: { path: string }) => f.path)).toContain("src/services/discounts.js");
    const implPrompt = harness.mock!.requests.map((q) => parse(q)).find((c) => c.role === "implementer")!.lastUser;
    expect(implPrompt).toMatch(/Where to make the change[\s\S]*src\/config\.js \(VIP_DISCOUNT_RATE lives here\)/);
    expect(implPrompt).toMatch(/## Conventions in this repository[\s\S]*ES modules/);
    const knowledge = JSON.parse(readFileSync(join(r.runDir, "artifacts", "repo_knowledge.json"), "utf8"));
    expect(knowledge.indexed).toBeGreaterThan(25);

    cpSync(join(EVAL_ROOT, "tasks", "shop-vip-rate", "hidden"), r.workspaceDir, { recursive: true });
    expect(passed(await runCommand({ kind: "test", command: "node --test", source: "oracle" }, { cwd: r.workspaceDir, timeoutMs: 60_000 }))).toBe(true);
  });

  it("explorer 'auto' skips exploration when the source fits the budget, and explores when it does not", async () => {
    const script = (c: Conversation): MockTurn => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "explorer") return submit({ targetFiles: [{ path: "src/config.js", reason: "rate" }], relatedFiles: [], newFiles: [], notes: "" });
      return unit([], "blocked");
    };
    const roomy = await setup(script, "node-shop");
    await runTask({ autoCommit: true, source: roomy.source, task: "VIP customers should get 10% off.", rt: roomy.rt, onEvent: roomy.onEvent });
    expect(roomy.events.some((e) => e.type === "stage" && e.stage === "explore")).toBe(false);
    expect(roomy.events.some((e) => e.type === "info" && /fits the context budget/.test(e.message))).toBe(true);
    await harness.mock!.close();

    // Same repo, model with a small context window: the source no longer fits, so the Explorer runs.
    harness.mock = await startMockLlm((req) => script(parse(req)));
    const home = mkdtempSync(join(tmpdir(), "sf-run-"));
    const smallRt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: harness.mock.baseUrl, LLM_API_KEY: "sk-run-test-key-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: home, LLM_RETRY_MAX: "0", LLM_CONTEXT_WINDOW: "8192", LLM_MAX_TOKENS: "2048" }));
    const events: RunEvent[] = [];
    await runTask({ autoCommit: true, source: await materializeFixture(EVAL_ROOT, "node-shop"), task: "VIP customers should get 10% off.", rt: smallRt, onEvent: (e) => events.push(e) });
    expect(events.some((e) => e.type === "stage" && e.stage === "explore" && e.status === "done")).toBe(true);
  });

  it("the p1 strategy (for A/B evaluation) skips exploration and uses keyword context", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "explorer") throw new Error("explorer must not run under p1");
      return unit([], "blocked");
    }, "node-shop");
    const r = await runTask({ autoCommit: true, source: s.source, task: "VIP customers should get 10% off.", rt: s.rt, contextStrategy: "p1" });
    expect(r.status).toBe("no_changes");
    expect(s.events.some((e) => e.type === "stage" && e.stage === "explore")).toBe(false);
    expect(JSON.parse(readFileSync(join(r.runDir, "artifacts", "context_pack.json"), "utf8")).strategy).toBe("p1");
  });

  // ── P3: planning, units, review ────────────────────────────────────────────

  const M_BRIEF = {
    ...BRIEF,
    summary: "Raise the VIP rate and report the version on /health",
    taskType: "feature",
    tier: "moderate",
    requirements: [
      { id: "R1", text: "VIP customers get 10% off", source: "user" },
      { id: "R2", text: "GET /health includes the package version", source: "user" },
    ],
  };
  const VIP_EDIT = { path: "src/config.js", edits: [{ oldText: "VIP_DISCOUNT_RATE = 0.01", newText: "VIP_DISCOUNT_RATE = 0.1" }] };
  const HEALTH_EDIT = { path: "src/http/handlers/health.js", edits: [{ oldText: "body: { ok: true }", newText: 'body: { ok: true, version: "3.4.0" }' }] };
  const unitFor = (c: Conversation) => /YOUR UNIT: (U\d+)/.exec(c.lastUser)?.[1];
  const plan = (target1: string) => ({
    approach: "Two independent small changes.",
    risks: [],
    units: [
      { id: "U1", title: "Raise VIP rate", intent: "Set the VIP rate to 10%.", targetFiles: [target1], newFiles: [], dependsOn: [], requirementIds: ["R1"], acceptanceCriteria: [{ id: "AC1", text: "VIP discount is 10%", check: "test" }] },
      { id: "U2", title: "Report version on health", intent: "Add version to /health.", targetFiles: ["src/http/handlers/health.js"], newFiles: [], dependsOn: ["U1"], requirementIds: ["R2"], acceptanceCriteria: [{ id: "AC1", text: "health body has version", check: "test" }] },
    ],
  });

  it("plans moderate work, executes units in order with chained snapshots, and reviews per concern", async () => {
    let planAttempts = 0;
    const s = await setup((c) => {
      if (c.role === "triage") return submit(M_BRIEF);
      if (c.role === "planner") {
        planAttempts++;
        return submit(plan(c.toolResults.length === 0 ? "config.js" : "src/config.js")); // first draft has a bad path
      }
      const u = unitFor(c);
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: u === "U1" ? VIP_EDIT : HEALTH_EDIT }] };
      return submit({ unitId: u, status: "done", filesChanged: [u === "U1" ? "src/config.js" : "src/http/handlers/health.js"], summary: `did ${u}`, testsAddedOrUpdated: [] });
    }, "node-shop");
    const r = await runTask({ autoCommit: true, source: s.source, task: "VIP 10% and version on health", rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(r.tier).toBe("moderate");
    expect(planAttempts).toBe(2);
    expect(r.units?.map((u) => `${u.unitId}:${u.status}:${u.files.map((f) => f.path).join(",")}`)).toEqual([
      "U1:done:src/config.js",
      "U2:done:src/http/handlers/health.js",
    ]);
    // Snapshots are chained private refs; the branch only gets the final commit.
    const u1 = (await git(r.workspaceDir, ["rev-parse", `refs/factory/${r.runId}/U1`])).stdout.trim();
    expect((await git(r.workspaceDir, ["rev-parse", `refs/factory/${r.runId}/U2^`])).stdout.trim()).toBe(u1);
    expect((await git(r.workspaceDir, ["rev-parse", `${r.branch}^`])).stdout.trim()).toBe(s.mainBefore);
    // Both units change one line each: tiny groups merge, so the plan has a single commit covering U1+U2.
    expect(r.commitPlan?.commits.map((c) => c.unitIds)).toEqual([["U1", "U2"]]);
    expect(r.commitShas).toHaveLength(1);
    // Moderate tasks review requirements, correctness and tests.
    const passes = harness.mock!.requests.map((q) => parse(q)).filter((c) => c.role === "reviewer").map((c) => c.pass);
    expect(new Set(passes)).toEqual(new Set(["requirements", "correctness", "tests"]));
    expect(r.review).toMatchObject({ rounds: 1, remaining: [] });
    // Unit 2's prompt knows what unit 1 did.
    const u2Prompt = harness.mock!.requests.map((q) => parse(q)).find((c) => c.role === "implementer" && unitFor(c) === "U2")!.lastUser;
    expect(u2Prompt).toMatch(/Already done[\s\S]*U1 Raise VIP rate: did U1/);
  });

  it("rolls a unit that keeps failing back to the last good snapshot and escalates", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(M_BRIEF);
      if (c.role === "planner") return submit(plan("src/config.js"));
      const u = unitFor(c) ?? "U2"; // fix prompts for U2 have no "YOUR UNIT" header
      if (u === "U1") return c.toolResults.length === 0 ? { toolCalls: [{ name: "edit", args: VIP_EDIT }] } : submit({ unitId: "U1", status: "done", filesChanged: ["src/config.js"], summary: "ok", testsAddedOrUpdated: [] });
      // U2 breaks an existing router test every time.
      if (c.toolResults.length === 0 && !/passed before/.test(c.lastUser)) return { toolCalls: [{ name: "write", args: { path: "src/http/handlers/health.js", content: "export function healthHandler() {\n  return { status: 500, body: {} };\n}\n" } }] };
      return submit({ unitId: "U2", status: "done", filesChanged: ["src/http/handlers/health.js"], summary: "tried", testsAddedOrUpdated: [] });
    }, "node-shop");
    const r = await runTask({ autoCommit: true, source: s.source, task: "VIP 10% and version on health", rt: s.rt, maxFixAttempts: 1, onEvent: s.onEvent });

    expect(r.status).toBe("escalated");
    expect(r.error).toMatch(/Unit U2 \(Report version on health\) could not be made to pass/);
    expect(r.units?.map((u) => `${u.unitId}:${u.status}`)).toEqual(["U1:done", "U2:failed"]);
    expect(r.commitSha).toBeUndefined();
    // Workspace = U1's snapshot exactly: U1's change kept, U2's broken file restored.
    expect(readFileSync(join(r.workspaceDir, "src/config.js"), "utf8")).toContain("VIP_DISCOUNT_RATE = 0.1");
    expect(readFileSync(join(r.workspaceDir, "src/http/handlers/health.js"), "utf8")).toContain("status: 200");
    expect(s.events.some((e) => e.type === "stage" && e.stage === "analyze_failure" && e.status === "done")).toBe(true);
  });

  it("acts on blocking review findings, re-reviews, and ignores vague findings without a file", async () => {
    let reviews = 0;
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "reviewer") {
        reviews++;
        if (reviews === 1) {
          return submit({
            findings: [
              { concern: "tests", severity: "blocking", file: "test/strings.test.js", problem: "No test for trailing punctuation", suggestedFix: "Add a test for 'Hello World!'" },
              { concern: "correctness", severity: "blocking", problem: "Might fail on emoji", suggestedFix: "Consider emoji" }, // no file → downgraded
            ],
            coverage: [{ requirementId: "R1", status: "covered", evidence: "src/strings.js slugify" }],
          });
        }
        return undefined; // clean re-review
      }
      if (/Reviewers found problems/.test(c.lastUser)) {
        expect(c.lastUser).toContain("No test for trailing punctuation");
        expect(c.lastUser).not.toContain("Might fail on emoji");
        if (c.toolResults.length === 0) {
          return { toolCalls: [{ name: "edit", args: { path: "test/strings.test.js", edits: [{ oldText: 'assert.equal(slugify("Hello World"), "hello-world");', newText: 'assert.equal(slugify("Hello World"), "hello-world");\n  assert.equal(slugify("Hello World!"), "hello-world");' }] } }] };
        }
        return submit({ unitId: "review-1", status: "done", filesChanged: ["test/strings.test.js"], summary: "added test", testsAddedOrUpdated: ["test/strings.test.js"] });
      }
      return goodImplementer(c);
    }, "node-strings", ["reviewer"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(r.review).toMatchObject({ rounds: 2, resolved: 1, remaining: [] });
    // The vague, file-less "blocking" finding was downgraded in round 1 and never sent to the fixer.
    const round1 = JSON.parse(readFileSync(join(r.runDir, "artifacts", "review_r1_combined.json"), "utf8"));
    expect(round1.normalized.find((f: { problem: string }) => /emoji/.test(f.problem))).toMatchObject({ severity: "minor" });
    expect(r.filesChanged?.map((f) => f.path).sort()).toEqual(["src/strings.js", "test/strings.test.js"]);
    expect(readFileSync(join(r.workspaceDir, "test/strings.test.js"), "utf8")).toContain('slugify("Hello World!")');
  });

  it("escalates instead of committing when blocking findings survive every round", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "reviewer") {
        return submit({ findings: [], coverage: [{ requirementId: "R1", status: "missing", evidence: "slugify still keeps the trailing hyphen" }] });
      }
      if (/Reviewers found problems/.test(c.lastUser)) return submit({ unitId: "review", status: "done", filesChanged: ["src/strings.js"], summary: "no-op", testsAddedOrUpdated: [] });
      return goodImplementer(c);
    }, "node-strings", ["reviewer"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, maxReviewRounds: 1 });

    expect(r.status).toBe("escalated");
    expect(r.commitSha).toBeUndefined();
    expect(r.review).toMatchObject({ rounds: 2 });
    expect(r.review!.remaining[0]).toMatchObject({ severity: "blocking", requirementId: "R1" });
    expect(r.error).toMatch(/Blocking review findings remain/);
  });

  it("rolls back a correction that breaks checks", async () => {
    let reviews = 0;
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "reviewer") {
        reviews++;
        return submit({ findings: [{ concern: "correctness", severity: "major", file: "src/strings.js", problem: "capitalize style", suggestedFix: "rewrite" }], coverage: [{ requirementId: "R1", status: "covered", evidence: "ok" }] });
      }
      if (/Reviewers found problems/.test(c.lastUser)) {
        if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str[0].toUpperCase() + str.slice(1);", newText: "return str;" }] } }] };
        return submit({ unitId: "review-1", status: "done", filesChanged: ["src/strings.js"], summary: "rewrote", testsAddedOrUpdated: [] });
      }
      return goodImplementer(c);
    }, "node-strings", ["reviewer"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(s.events.some((e) => e.type === "stage" && e.stage === "correct" && e.status === "failed" && /rolled back/.test(e.detail ?? ""))).toBe(true);
    expect(readFileSync(join(r.workspaceDir, "src/strings.js"), "utf8")).toContain("str[0].toUpperCase()");
    // Only a major finding remains: committed, with the finding recorded in the commit message.
    expect(r.status, r.error).toBe("committed");
    expect(r.commitMessage).toMatch(/Review notes \(accepted\):\n- \[major\] src\/strings\.js: capitalize style/);
    expect(reviews).toBe(1);
  });

  it("validates units only for the projects they touch, then runs a final full validation (monorepo)", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit({ ...BRIEF, summary: "Add a short price label" });
      if (c.toolResults.length === 0) {
        return { toolCalls: [{ name: "write", args: { path: "web/src/short.js", content: "export function shortLabel(amount) {\n  return `${amount}€`;\n}\n" } }] };
      }
      if (c.toolResults.length === 1) return { toolCalls: [{ name: "run_check", args: { kind: "test" } }] }; // bare kind is ambiguous here
      if (c.toolResults.length === 2) return { toolCalls: [{ name: "run_check", args: { kind: "web:test" } }] };
      return unit(["web/src/short.js"]);
    }, "mono-node");
    const r = await runTask({ autoCommit: true, source: s.source, task: "Add a short price label", rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    const info = s.events.filter((e) => e.type === "info").map((e) => (e as { message: string }).message);
    expect(info.find((m) => m.startsWith("projects:"))).toMatch(/api\/ node.*web\/ node.*checks: api:test, web:test/);
    expect(info).toContain("checking only the projects this change touches; skipped api:test (validated in the final full run)");
    const checks = s.events.filter((e) => e.type === "check").map((e) => `${(e as { label: string }).label}:${(e as { result: { id: string } }).result.id}`);
    expect(checks.filter((c) => c.startsWith("baseline:"))).toEqual([]); // everything passed: the original code was never checked
    expect(checks).toEqual(expect.arrayContaining(["U1-attempt0:web:test", "final:api:test", "final:web:test"]));
    expect(checks).not.toContain("U1-attempt0:api:test");
    expect(s.events.some((e) => e.type === "stage" && e.stage === "validate" && e.status === "done" && e.detail === "final: no new failures in any project")).toBe(true);
    // The agent's ambiguous `run_check test` was refused with the available ids, not silently guessed.
    const toolResults = harness.mock!.requests.map((q) => parse(q)).filter((c) => c.role === "implementer").flatMap((c) => c.toolResults);
    expect(toolResults.some((t) => /No "test" check exists\. Available: api:test \(in api\/\), web:test \(in web\/\)/.test(t))).toBe(true);
    expect(toolResults.some((t) => /`npm test` \(in web\/\) PASSED/.test(t))).toBe(true);
  });

  it("starts installs of different projects together", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit({ ...BRIEF, summary: "Add a short price label" });
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "web/src/short.js", content: "export const shortLabel = (amount) => `${amount}€`;\n" } }] };
      return unit(["web/src/short.js"]);
    }, "mono-node");
    // Give both projects one offline (file:) dependency so each yields an install command.
    for (const p of ["api", "web"]) {
      mkdirSync(join(s.source, p, "local-dep"), { recursive: true });
      writeFileSync(join(s.source, p, "local-dep", "package.json"), JSON.stringify({ name: `${p}-dep`, version: "1.0.0" }));
      const pkgPath = join(s.source, p, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      writeFileSync(pkgPath, JSON.stringify({ ...pkg, dependencies: { [`${p}-dep`]: "file:./local-dep" } }, null, 2));
    }
    await git(s.source, ["add", "-A"]);
    await git(s.source, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "add deps"]);
    await runTask({ autoCommit: true, source: s.source, task: "Add a short price label", rt: s.rt, onEvent: s.onEvent });

    const idx = (pred: (e: RunEvent) => boolean) => s.events.findIndex(pred);
    const starts = ["api/", "web/"].map((d) => idx((e) => e.type === "info" && e.message.startsWith(`installing dependencies in ${d}`)));
    const firstCheck = idx((e) => e.type === "check" && e.label === "install");
    expect(starts.every((i) => i >= 0)).toBe(true);
    expect(firstCheck).toBeGreaterThan(Math.max(...starts));
  });

  it("keeps files that installs/checks rewrite out of the change, and re-runs a flaky failure instead of blaming the change", async () => {
    // The change adds a test that fails on its first run only (a marker outside the repo flips it).
    const marker = join(mkdtempSync(join(tmpdir(), "sf-flaky-")), "seen");
    const flakyTest = [
      'import { test } from "node:test";',
      'import { existsSync, writeFileSync } from "node:fs";',
      `const marker = ${JSON.stringify(marker)};`,
      'test("flaky on first run", () => {',
      "  if (!existsSync(marker)) { writeFileSync(marker, \"x\"); throw new Error(\"first run fails\"); }",
      "});",
      "",
    ].join("\n");
    const s = await setup((c) => {
      if (c.role === "triage") return submit({ ...BRIEF, summary: "Add a multiply helper" });
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "src/mul.js", content: "export function mul(a, b) {\n  return a * b;\n}\n" } }] };
      if (c.toolResults.length === 1) return { toolCalls: [{ name: "write", args: { path: "test/flaky.test.js", content: flakyTest } }] };
      return unit(["src/mul.js", "test/flaky.test.js"]);
    }, "churn-node");
    const r = await runTask({ autoCommit: true, source: s.source, task: "Add a multiply helper", rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    const messages = s.events.filter((e) => e.type === "info" || e.type === "warn").map((e) => (e as { message: string }).message);
    expect(messages.some((m) => /installs\/checks modify 1 file\(s\) on their own \(generated\/stamp\.txt\)/.test(m))).toBe(true);
    expect(messages.some((m) => /^test failed once and passed on an identical re-run: probably a flaky test/.test(m))).toBe(true);
    // The tooling-rewritten file is in neither the commit nor the diff; the real change is.
    expect(r.filesChanged?.map((f) => f.path).sort()).toEqual(["src/mul.js", "test/flaky.test.js"]);
    const committed = (await git(r.workspaceDir, ["show", "--name-only", "--format=", r.commitSha!])).stdout.trim().split("\n").sort();
    expect(committed).toEqual(["src/mul.js", "test/flaky.test.js"]);
  });

  it("keeps the change's own files when a check rewrites them (a formatter), instead of reverting them", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit({ ...BRIEF, summary: "Add a multiply helper" });
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "src/mul.js", content: "export function mul(a, b) {\n  return a*b;\n}\n" } }] };
      return unit(["src/mul.js"]);
    });
    // The repository's test script also "formats" src/: it spaces out `a*b` (and leaves formatted files alone).
    const fmt = [
      'import { readdirSync, readFileSync, writeFileSync } from "node:fs";',
      'for (const f of readdirSync("src")) {',
      '  const p = `src/${f}`; const s = readFileSync(p, "utf8"); const t = s.replace(/a\\*b/g, "a * b");',
      "  if (t !== s) writeFileSync(p, t);",
      "}",
      "",
    ].join("\n");
    writeFileSync(join(s.source, "fmt.js"), fmt);
    const pkgPath = join(s.source, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, test: "node --test && node fmt.js" } }, null, 2));
    await git(s.source, ["add", "-A"]);
    await git(s.source, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "format in test"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: "Add a multiply helper", rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    const messages = s.events.filter((e) => e.type === "info" || e.type === "warn").map((e) => (e as { message: string }).message);
    expect(messages.some((m) => /^1 file\(s\) the change touches were rewritten by a check and kept as rewritten \(src\/mul\.js\)/.test(m))).toBe(true);
    expect(messages.some((m) => /on their own/.test(m))).toBe(false);
    expect(r.filesChanged?.map((f) => f.path)).toEqual(["src/mul.js"]);
    const content = (await git(r.workspaceDir, ["show", `${r.commitSha!}:src/mul.js`])).stdout;
    expect(content).toContain("return a * b;");
  });

  it("checks the original code only for a check that fails, and does not blame the change for it", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)));
    // The repository's test suite already fails before any change (unrelated to the task).
    writeFileSync(join(s.source, "test", "broken.test.js"), 'import { test } from "node:test";\ntest("needs a database", () => { throw new Error("no database"); });\n');
    await git(s.source, ["add", "-A"]);
    await git(s.source, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "add a broken test"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).not.toBe("validation_failed");
    expect(r.status, r.error).toBe("committed");
    const baselineChecks = s.events.flatMap((e) => (e.type === "check" && e.label === "baseline" ? [e.result.id] : []));
    expect(baselineChecks).toEqual(["test"]); // once per run, although the agent and two validations saw it fail
    expect(r.baselineFailures).toEqual(["test"]);
    expect(s.events.some((e) => e.type === "warn" && /already fails on the original code/.test(e.message))).toBe(true);
    // The agent was told the failure is not its doing; the change itself is intact after the base-commit check.
    const toolResults = harness.mock!.requests.map((q) => parse(q)).filter((c) => c.role === "implementer").flatMap((c) => c.toolResults);
    expect(toolResults.some((t) => /ALREADY FAILED before your change/.test(t))).toBe(true);
    expect(r.filesChanged).toEqual([{ status: "M", path: "src/strings.js" }]);
    expect(JSON.parse(readFileSync(join(r.runDir, "artifacts", "baseline.json"), "utf8")).results.map((x: { id: string }) => x.id)).toEqual(["test"]);
  });

  it("keeps baseline lessons when a run stops before validating", async () => {
    const question = {
      id: "Q1", kind: "decision", context: "Two slug styles exist", question: "Keep unicode letters?", blocking: true,
      options: [{ id: "a", label: "Keep", tradeoffs: "i18n" }, { id: "b", label: "Strip", tradeoffs: "ASCII only" }],
    };
    const s = await setup((c) => (c.role === "triage" ? submit({ ...BRIEF, questions: [question] }) : goodImplementer(c)));
    new LessonStore(s.rt.config.homeDir, s.source, ["node"]).observe("earlier", [{ key: "baseline:test", kind: "environment", text: 'Check "test" already fails on the unchanged repository.' }], ["baseline"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });

    expect(r.status).toBe("needs_input");
    // No validation ran, so nothing showed the failure is gone: the lesson must survive.
    expect(new LessonStore(s.rt.config.homeDir, s.source, ["node"]).all().map((l) => l.key)).toContain("baseline:test");
  });

  it("learns from a run that struggled and reuses the lesson in the next run on the same repository", async () => {
    const LESSON = "Slug helpers in src/strings.js must trim hyphens at both ends; tests check trailing hyphens too.";
    let triageCalls = 0;
    let curatorDigest = "";
    const s = await setup(
      (c) => {
        if (c.role === "triage") {
          triageCalls++;
          return submit(BRIEF);
        }
        if (c.role === "curator") {
          curatorDigest = c.lastUser;
          return submit({ updates: [{ action: "add", kind: "pitfall", scope: "project", triggers: ["slug", "strings.js"], text: LESSON, confidence: "medium" }] });
        }
        if (triageCalls === 1) {
          // Run 1: the first attempt breaks another helper; the fix attempt repairs it (a struggle worth learning from).
          if (/passed before/.test(c.lastUser)) {
            if (c.toolResults.length === 0) {
              return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str.toLowerCase();", newText: "return str[0].toUpperCase() + str.slice(1);" }] } }] };
            }
            return unit(["src/strings.js"]);
          }
          if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: FIX_EDIT }] };
          if (c.toolResults.length === 1) {
            return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str[0].toUpperCase() + str.slice(1);", newText: "return str.toLowerCase();" }] } }] };
          }
          return unit(["src/strings.js"]);
        }
        return goodImplementer(c);
      },
      "node-strings",
      ["curator"],
    );
    const r1 = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });
    expect(r1.status, r1.error).toBe("committed");
    expect(r1.units?.[0]?.attempts).toBe(2);
    expect(curatorDigest).toMatch(/after 2 attempt\(s\)/); // the curator saw the struggle
    expect(r1.learning?.curator?.added).toHaveLength(1);
    const lessonId = r1.learning!.curator!.added[0]!;

    // Run 2 on the same repository: the lesson reaches the implementer, and is recorded as used.
    const before = harness.mock!.requests.length;
    const r2 = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
    expect(r2.status, r2.error).toBe("committed");
    const implementerPrompts = harness.mock!.requests.slice(before).map((q) => parse(q)).filter((c) => c.role === "implementer").map((c) => c.lastUser);
    expect(implementerPrompts.some((p) => p.includes(LESSON) && p.includes("Lessons from earlier runs"))).toBe(true);
    expect(r2.learning?.used).toContain(lessonId);
    expect(r2.learning?.skippedCurator).toMatch(/smoothly/); // a clean run does not call the curator
    expect(readFileSync(join(r2.runDir, "artifacts", "lessons.json"), "utf8")).toContain(lessonId);
  });

  it("refuses to commit a diff that contains a credential", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "src/config.js", content: 'export const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";\n' } }] };
      return unit(["src/config.js"]);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
    expect(r.status).toBe("blocked_by_hygiene");
    expect(r.hygiene?.[0]).toMatchObject({ rule: "secret", file: "src/config.js" });
    expect(r.commitSha).toBeUndefined();
  });
});
