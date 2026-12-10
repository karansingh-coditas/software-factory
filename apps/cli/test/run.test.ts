import { cpSync, existsSync, readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@factory/config";
import { git } from "@factory/git";
import { runTask, type RunEvent } from "@factory/orchestrator";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { passed, runCommand } from "@factory/validation";
import { startMockLlm, textOf, type MockLlm, type MockTurn, type RecordedRequest } from "../../../packages/pi-runtime/test/mock-llm.ts";
import { materializeFixture } from "../src/eval.ts";

const EVAL_ROOT = resolve(__dirname, "../../../eval");
const TASK = "slugify leaves a trailing hyphen when the title ends with punctuation. Fix it.";

const BRIEF = {
  summary: "Strip leading and trailing hyphens in slugify",
  taskType: "bugfix",
  requirements: [{ id: "R1", text: "slugify('Hello World!') returns 'hello-world'", source: "user" }],
  assumptions: [],
  questions: [],
  tier: "S",
  tierSignals: ["one function"],
  outOfScope: [],
};

const FIX_EDIT = { path: "src/strings.js", edits: [{ oldText: '.replace(/^-/, "");', newText: '.replace(/^-+|-+$/g, "");' }] };

interface Conversation {
  role: "triage" | "explorer" | "implementer";
  toolResults: string[];
  lastUser: string;
  req: RecordedRequest;
}

function parse(req: RecordedRequest): Conversation {
  const msgs = req.body.messages;
  const system = msgs.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("");
  const users = msgs.filter((m) => m.role === "user").map((m) => textOf(m.content));
  // Tool results since the latest user message only: each prompt (incl. fix prompts) starts a fresh exchange.
  const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
  const toolResults = msgs.slice(lastUserIdx).filter((m) => m.role === "tool").map((m) => textOf(m.content));
  const role = system.includes("Triage agent") ? "triage" : system.includes("Explorer agent") ? "explorer" : "implementer";
  return { role, toolResults, lastUser: users.at(-1) ?? "", req };
}

const submit = (args: unknown): MockTurn => ({ toolCalls: [{ name: "submit_result", args }] });
const unit = (files: string[], status = "done") => submit({ unitId: "U1", status, filesChanged: files, summary: "done", testsAddedOrUpdated: [] });

/** Competent implementer: read, edit, run tests, submit. */
function goodImplementer(c: Conversation): MockTurn {
  if (c.toolResults.length === 0) return { toolCalls: [{ name: "read", args: { path: "src/strings.js" } }] };
  if (c.toolResults.length === 1) return { toolCalls: [{ name: "edit", args: FIX_EDIT }] };
  if (c.toolResults.length === 2) return { toolCalls: [{ name: "run_check", args: { kind: "test" } }] };
  return unit(["src/strings.js"]);
}

let mock: MockLlm | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

async function setup(script: (c: Conversation) => MockTurn, fixture = "node-strings") {
  mock = await startMockLlm((req) => script(parse(req)));
  const home = mkdtempSync(join(tmpdir(), "sf-run-"));
  const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: mock.baseUrl, LLM_API_KEY: "sk-run-test-key-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: home, LLM_RETRY_MAX: "0" }));
  const source = await materializeFixture(EVAL_ROOT, fixture);
  const mainBefore = (await git(source, ["rev-parse", "main"])).stdout.trim();
  const events: RunEvent[] = [];
  return { rt, source, mainBefore, events, onEvent: (e: RunEvent) => events.push(e) };
}

async function hiddenTestsPass(workspace: string) {
  cpSync(join(EVAL_ROOT, "tasks", "ns-slug-trailing", "hidden"), workspace, { recursive: true });
  return passed(await runCommand({ kind: "test", command: "node --test", source: "oracle" }, { cwd: workspace, timeoutMs: 60_000 }));
}

describe("runTask (end-to-end against a scripted model)", { timeout: 120_000 }, () => {
  it("clones, triages, implements, validates and commits on a factory branch", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)));
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(r.branch).toMatch(/^factory\/bugfix-strip-leading-and-trailing-hyphens[a-z-]*-[0-9a-f]{6}$/);
    expect(r.branch!.length).toBeLessThanOrEqual("factory/".length + 12 + 1 + 40 + 1 + 6);
    expect(r.commitMessage).toMatch(/^fix: strip leading and trailing hyphens in slugify\n/);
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
      if (c.lastUser.includes("these checks passed before your change")) {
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
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(s.events.filter((e) => e.type === "stage" && e.stage === "validate" && e.status === "failed")).toHaveLength(1);
    expect(s.events.some((e) => e.type === "stage" && e.stage === "implement" && e.status === "start" && e.detail === "fix attempt 1")).toBe(true);
    const fixPrompt = mock!.requests.map((q) => parse(q).lastUser).find((u) => u.includes("these checks passed before your change"));
    expect(fixPrompt).toMatch(/capitalize/); // the failing test output reached the model
    expect(await hiddenTestsPass(r.workspaceDir)).toBe(true);
  });

  it("leaves changes uncommitted when checks keep failing", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.toolResults.length === 0 && !c.lastUser.includes("these checks passed")) {
        return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "return str[0].toUpperCase() + str.slice(1);", newText: "return str;" }] } }] };
      }
      return unit(["src/strings.js"]);
    });
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt, maxFixAttempts: 1, onEvent: s.onEvent });
    expect(r.status).toBe("validation_failed");
    expect(r.commitSha).toBeUndefined();
    expect((await git(r.workspaceDir, ["rev-parse", "HEAD"])).stdout.trim()).toBe(s.mainBefore);
  });

  it("stops with needs_input when triage raises a blocking question, before creating a branch", async () => {
    const question = {
      id: "Q1", kind: "decision", context: "Two slug styles exist", question: "Keep unicode letters?", blocking: true,
      options: [{ id: "a", label: "Keep", tradeoffs: "i18n" }, { id: "b", label: "Strip", tradeoffs: "ASCII only" }],
    };
    const s = await setup((c) => (c.role === "triage" ? submit({ ...BRIEF, questions: [question] }) : goodImplementer(c)));
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt });
    expect(r.status).toBe("needs_input");
    expect(r.questions?.[0]?.question).toBe("Keep unicode letters?");
    expect(r.branch).toBeUndefined();
    expect(mock!.requests.every((q) => parse(q).role === "triage")).toBe(true);
  });

  it("reports no_changes when the implementer changes nothing", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : unit([], "blocked")));
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt });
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
    const r = await runTask({ source: s.source, task: "VIP customers should get 10% off, but they only get 1%.", rt: s.rt, explorer: "always", onEvent: s.onEvent });

    expect(r.status, r.error).toBe("committed");
    expect(explorerAttempts).toBe(2);
    expect(s.events.some((e) => e.type === "stage" && e.stage === "explore" && e.status === "done" && e.detail === "targets: src/config.js")).toBe(true);
    const pack = JSON.parse(readFileSync(join(r.runDir, "artifacts", "context_pack.json"), "utf8"));
    expect(pack.files[0]).toMatchObject({ path: "src/config.js", origin: "target" });
    expect(pack.files.map((f: { path: string }) => f.path)).toContain("src/services/discounts.js");
    const implPrompt = mock!.requests.map((q) => parse(q)).find((c) => c.role === "implementer")!.lastUser;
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
    await runTask({ source: roomy.source, task: "VIP customers should get 10% off.", rt: roomy.rt, onEvent: roomy.onEvent });
    expect(roomy.events.some((e) => e.type === "stage" && e.stage === "explore")).toBe(false);
    expect(roomy.events.some((e) => e.type === "info" && /fits the context budget/.test(e.message))).toBe(true);
    await mock!.close();

    // Same repo, model with a small context window: the source no longer fits, so the Explorer runs.
    mock = await startMockLlm((req) => script(parse(req)));
    const home = mkdtempSync(join(tmpdir(), "sf-run-"));
    const smallRt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: mock.baseUrl, LLM_API_KEY: "sk-run-test-key-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: home, LLM_RETRY_MAX: "0", LLM_CONTEXT_WINDOW: "8192", LLM_MAX_TOKENS: "2048" }));
    const events: RunEvent[] = [];
    await runTask({ source: await materializeFixture(EVAL_ROOT, "node-shop"), task: "VIP customers should get 10% off.", rt: smallRt, onEvent: (e) => events.push(e) });
    expect(events.some((e) => e.type === "stage" && e.stage === "explore" && e.status === "done")).toBe(true);
  });

  it("the p1 strategy (for A/B evaluation) skips exploration and uses keyword context", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "explorer") throw new Error("explorer must not run under p1");
      return unit([], "blocked");
    }, "node-shop");
    const r = await runTask({ source: s.source, task: "VIP customers should get 10% off.", rt: s.rt, contextStrategy: "p1" });
    expect(r.status).toBe("no_changes");
    expect(s.events.some((e) => e.type === "stage" && e.stage === "explore")).toBe(false);
    expect(JSON.parse(readFileSync(join(r.runDir, "artifacts", "context_pack.json"), "utf8")).strategy).toBe("p1");
  });

  it("refuses to commit a diff that contains a credential", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "src/config.js", content: 'export const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";\n' } }] };
      return unit(["src/config.js"]);
    });
    const r = await runTask({ source: s.source, task: TASK, rt: s.rt });
    expect(r.status).toBe("blocked_by_hygiene");
    expect(r.hygiene?.[0]).toMatchObject({ rule: "secret", file: "src/config.js" });
    expect(r.commitSha).toBeUndefined();
  });
});
