/** Shared harness for end-to-end pipeline tests against a scripted mock model. */
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@factory/config";
import { git } from "@factory/git";
import type { RunEvent } from "@factory/orchestrator";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { passed, runCommand } from "@factory/validation";
import { startMockLlm, textOf, type MockLlm, type MockTurn, type RecordedRequest } from "../../../packages/pi-runtime/test/mock-llm.ts";
import { materializeFixture } from "../src/eval.ts";

export type { MockTurn };

export const EVAL_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../eval");
export const TASK = "slugify leaves a trailing hyphen when the title ends with punctuation. Fix it.";

export const BRIEF = {
  summary: "Strip leading and trailing hyphens in slugify",
  taskType: "bugfix",
  requirements: [{ id: "R1", text: "slugify('Hello World!') returns 'hello-world'", source: "user" }],
  assumptions: [],
  questions: [],
  tier: "routine",
  tierSignals: ["one function"],
  outOfScope: [],
};

export const FIX_EDIT = { path: "src/strings.js", edits: [{ oldText: '.replace(/^-/, "");', newText: '.replace(/^-+|-+$/g, "");' }] };

export interface Conversation {
  role: "triage" | "explorer" | "planner" | "replanner" | "analyst" | "reviewer" | "composer" | "curator" | "architect" | "implementer";
  /** Review pass for reviewers ("combined", "requirements", ...). */
  pass?: string;
  toolResults: string[];
  lastUser: string;
  req: RecordedRequest;
}

export function parse(req: RecordedRequest): Conversation {
  const msgs = req.body.messages;
  const system = msgs.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("");
  const users = msgs.filter((m) => m.role === "user").map((m) => textOf(m.content));
  // Tool results since the latest user message only: each prompt (incl. fix prompts) starts a fresh exchange.
  const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
  const toolResults = msgs.slice(lastUserIdx).filter((m) => m.role === "tool").map((m) => textOf(m.content));
  const reviewer = /You are a (\w+) reviewer/.exec(system);
  const role: Conversation["role"] = system.includes("Triage agent") ? "triage"
    : system.includes("Explorer agent") ? "explorer"
    : system.includes("Replanner agent") ? "replanner"
    : system.includes("Planner agent") ? "planner"
    : system.includes("Failure Analyst") ? "analyst"
    : reviewer ? "reviewer"
    : system.includes("You write git commit messages") ? "composer"
    : system.includes("You maintain a short list of lessons") ? "curator"
    : system.includes("You are the Architect agent") ? "architect"
    : "implementer";
  return { role, ...(reviewer ? { pass: reviewer[1] === "code" ? "combined" : reviewer[1] } : {}), toolResults, lastUser: users.at(-1) ?? "", req };
}

/** A clean review: no findings, every requirement in the prompt covered. */
export function cleanReview(c: Conversation): MockTurn {
  const ids = [...c.lastUser.matchAll(/^- (R\d+):/gm)].map((m) => m[1]!);
  const wantsCoverage = c.pass === "combined" || c.pass === "requirements";
  return submit({ findings: [], coverage: wantsCoverage ? ids.map((id) => ({ requirementId: id, status: "covered", evidence: "in the diff" })) : [] });
}

export const submit = (args: unknown): MockTurn => ({ toolCalls: [{ name: "submit_result", args }] });
export const unit = (files: string[], status = "done") => submit({ unitId: "U1", status, filesChanged: files, summary: "done", testsAddedOrUpdated: [] });

/** Competent implementer: read, edit, run tests, submit. */
export function goodImplementer(c: Conversation): MockTurn {
  if (c.toolResults.length === 0) return { toolCalls: [{ name: "read", args: { path: "src/strings.js" } }] };
  if (c.toolResults.length === 1) return { toolCalls: [{ name: "edit", args: FIX_EDIT }] };
  if (c.toolResults.length === 2) return { toolCalls: [{ name: "run_check", args: { kind: "test" } }] };
  return unit(["src/strings.js"]);
}

export const harness: { mock: MockLlm | undefined } = { mock: undefined };

/** Call from each test file: afterEach(closeMock). */
export async function closeMock() {
  await harness.mock?.close();
  harness.mock = undefined;
}

/**
 * Scripts return a turn, or undefined to fall back to defaults: reviewers approve, the analyst points
 * at the first file in the unit. Tests only script the roles they care about.
 */
export type Script = (c: Conversation) => MockTurn | undefined;
export function withDefaults(script: Script, custom: readonly Conversation["role"][] = []) {
  return (c: Conversation): MockTurn => {
    const defaulted = (c.role === "reviewer" || c.role === "analyst" || c.role === "composer" || c.role === "curator") && !custom.includes(c.role);
    const turn = defaulted ? undefined : script(c);
    if (turn) return turn;
    if (c.role === "reviewer") return cleanReview(c);
    if (c.role === "analyst") {
      const file = /^\+\+\+ b\/(.+)$/m.exec(c.lastUser)?.[1] ?? "README.md"; // first file in the diff shown to it
      return submit({ fixTasks: [{ file, problem: "a check broke", suggestedFix: "restore it" }], preexistingOrFlaky: false });
    }
    if (c.role === "composer") {
      const ids = [...c.lastUser.matchAll(/^### (C\d+)$/gm)].map((m) => m[1]!);
      return submit({ messages: ids.map((id) => ({ id, subject: `feat: change ${id.toLowerCase()}`, body: `Body of ${id}.` })) });
    }
    if (c.role === "curator") return submit({ updates: [] });
    throw new Error(`unscripted ${c.role} turn`);
  };
}

export async function setup(script: Script, fixture = "node-strings", custom: readonly Conversation["role"][] = [], extraEnv: Record<string, string> = {}) {
  const full = withDefaults(script, custom);
  harness.mock = await startMockLlm((req) => full(parse(req)));
  const home = mkdtempSync(join(tmpdir(), "sf-run-"));
  const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: harness.mock.baseUrl, LLM_API_KEY: "sk-run-test-key-0123456789", LLM_MODEL_ID: "m", FACTORY_HOME: home, LLM_RETRY_MAX: "0", FACTORY_SANDBOX: "host", ...extraEnv }));
  const source = await materializeFixture(EVAL_ROOT, fixture);
  const mainBefore = (await git(source, ["rev-parse", "--verify", "-q", "main"], { allowFailure: true })).stdout.trim();
  const events: RunEvent[] = [];
  return { rt, source, mainBefore, events, onEvent: (e: RunEvent) => events.push(e) };
}

export async function hiddenTestsPass(workspace: string) {
  cpSync(join(EVAL_ROOT, "tasks", "ns-slug-trailing", "hidden"), workspace, { recursive: true });
  return passed(await runCommand({ kind: "test", command: "node --test", source: "oracle" }, { cwd: workspace, timeoutMs: 60_000 }));
}

