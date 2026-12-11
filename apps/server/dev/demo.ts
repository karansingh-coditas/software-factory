/**
 * UI demo: the real server and pipeline driven by a scripted mock model (no LLM, no API key), with
 * runs in every interesting state. For developing the UI and for screenshots.
 *
 *   npm run web:build && npm run web:demo      → prints the URL
 *
 * Task markers steer the scripted model: [ask] raises a blocking question, [assume] makes triage ask a
 * non-blocking question (the run goes on), [escalate] makes the reviewer refuse, [multi] plans two units.
 * A test MCP server ("docs") is connected for the MCP servers page.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, McpStore } from "@factory/config";
import { approveCommits, grantPushApproval, loadRunState, pushRun } from "@factory/orchestrator";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { startMockLlm, type MockTurn } from "../../../packages/pi-runtime/test/mock-llm.ts";
import { cleanReview, parse, submit, type Conversation } from "../../cli/test/harness.ts";
import { materializeFixture } from "../../cli/src/eval.ts";
import { RunManager } from "../src/manager.ts";
import { startServer } from "../src/server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const EVAL_ROOT = resolve(here, "../../../eval");

const FORMAT_JS = "/** Format helpers. */\nexport function pct(n) {\n  return `${Math.round(n * 100)}%`;\n}\n\nexport function pad(n, w) {\n  const sign = n < 0 ? \"-\" : \"\";\n  return sign + String(Math.abs(n)).padStart(w, \"0\");\n}\n";
const TEXT_JS = "/** Text helpers. */\nexport function initials(name) {\n  return name\n    .split(/\\s+/)\n    .map((p) => p[0])\n    .join(\"\");\n}\n";

const QUESTION = {
  id: "Q1",
  kind: "decision",
  context: "The shop stores prices in a single currency today, and the task does not say which currency refunds use.",
  question: "Which currency should refunds be issued in?",
  blocking: true,
  recommendedOptionId: "order",
  options: [
    { id: "order", label: "The order's original currency", tradeoffs: "Matches what the customer paid; needs the currency stored per order." },
    { id: "shop", label: "The shop's current currency", tradeoffs: "Simplest; may differ from what the customer paid if the currency changes." },
  ],
};

function brief(c: Conversation) {
  const multi = c.lastUser.includes("[multi]");
  return {
    summary: multi ? "Add percentage/padding format helpers and a name-initials text helper" : c.lastUser.includes("[escalate]") ? "Add a pct() formatting helper for discount labels" : "Add order refunds with a refund notification",
    taskType: "feature",
    requirements: multi
      ? [{ id: "R1", text: "pct(0.25) returns '25%' and pad(-7, 3) returns '-007'", source: "user" }, { id: "R2", text: "initials('Ada Lovelace') returns 'AL'", source: "user" }]
      : [{ id: "R1", text: "pct(0.25) returns '25%'", source: "user" }],
    assumptions: [{ id: "A1", text: "Helpers live in src/util next to the existing string helpers and use ES module exports.", impact: "low" }],
    questions: c.lastUser.includes("[ask]") && !c.lastUser.includes("Answers to your earlier questions") ? [QUESTION] : [],
    tier: multi ? "moderate" : "routine",
    tierSignals: [],
    outOfScope: [],
  };
}

function script(c: Conversation): MockTurn {
  switch (c.role) {
    case "triage":
      if (c.lastUser.includes("[assume]") && c.toolResults.length === 0) {
        return {
          toolCalls: [{
            name: "ask_user",
            args: {
              question: "Should pct() show one decimal place for values that are not whole (12.5%), or round to whole percent (13%)?",
              context: "Discount labels use pct(). Finance reports usually need one decimal; the shop's banners round today.",
              kind: "crucial_assumption",
              options: [
                { id: "decimal", label: "One decimal when not whole (12.5%)", tradeoffs: "Matches finance; labels get slightly longer." },
                { id: "round", label: "Round to whole percent (13%)", tradeoffs: "Matches today's banners; finance figures differ." },
              ],
              recommendedOptionId: "decimal",
            },
          }],
        };
      }
      return submit(brief(c));
    case "planner":
      return submit({
        approach: "Two small helper modules, each with its own commit.",
        risks: [],
        units: [
          { id: "U1", title: "Add format helpers", intent: "Create src/util/format.js with pct and pad.", targetFiles: [], newFiles: ["src/util/format.js"], dependsOn: [], requirementIds: ["R1"], acceptanceCriteria: [{ id: "AC1", text: "pct(0.25) is 25%", check: "test" }] },
          { id: "U2", title: "Add text helpers", intent: "Create src/util/text.js with initials.", targetFiles: [], newFiles: ["src/util/text.js"], dependsOn: ["U1"], requirementIds: ["R2"], acceptanceCriteria: [{ id: "AC1", text: "initials('Ada Lovelace') is AL", check: "test" }] },
        ],
      });
    case "reviewer":
      // Reviewers never see the raw task, only the brief: key the scripted refusal on the brief's summary.
      if (c.lastUser.includes("pct() formatting helper for discount labels")) {
        return submit({
          findings: [{ concern: "correctness", severity: "blocking", file: "src/util/format.js", line: 3, problem: "pct() rounds 0.125 to 13% but finance expects one decimal place (12.5%).", suggestedFix: "Format with one decimal when the value is not whole." }],
          coverage: c.pass === "combined" || c.pass === "requirements" ? [{ requirementId: "R1", status: "partial", evidence: "rounding differs from the expected format" }] : [],
        });
      }
      return cleanReview(c);
    case "composer": {
      const ids = [...c.lastUser.matchAll(/^### (C\d+)$/gm)].map((m) => m[1]!);
      const subjects: Record<string, string> = { C1: "feat(util): add pct and pad format helpers", C2: "feat(util): add initials text helper" };
      return submit({ messages: ids.map((id) => ({ id, subject: subjects[id] ?? `feat(util): change ${id}`, body: "Small, dependency-free helpers used by the discount and customer views." })) });
    }
    case "curator":
      return submit({ updates: c.lastUser.includes("pct()") ? [{ action: "add", kind: "convention", scope: "project", triggers: ["pct", "format.js", "percent"], text: "Percentages shown to finance use one decimal place when not whole (12.5%, not 13%).", confidence: "medium" }] : [] });
    case "analyst":
      return submit({ fixTasks: [{ file: "src/util/format.js", problem: "n/a", suggestedFix: "n/a" }], preexistingOrFlaky: false });
    default: {
      if (/Reviewers found problems/.test(c.lastUser)) return submit({ unitId: "review", status: "done", filesChanged: ["src/util/format.js"], summary: "kept", testsAddedOrUpdated: [] });
      const unit = /YOUR UNIT: (U\d+)/.exec(c.lastUser)?.[1] ?? "U1";
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: unit === "U2" ? { path: "src/util/text.js", content: TEXT_JS } : { path: "src/util/format.js", content: FORMAT_JS } }] };
      return submit({ unitId: unit, status: "done", filesChanged: [unit === "U2" ? "src/util/text.js" : "src/util/format.js"], summary: unit === "U2" ? "Added initials()" : "Added pct() and pad()", testsAddedOrUpdated: [] });
    }
  }
}

async function main() {
  const mock = await startMockLlm((req) => script(parse(req)));
  const home = process.env.DEMO_HOME ?? mkdtempSync(join(tmpdir(), "sf-demo-"));
  // A connected MCP server for the MCP page (the factory's own test server).
  new McpStore(join(home, "mcp.json")).put("docs", { command: process.execPath, args: [resolve(here, "../../../packages/pi-runtime/test/fixtures/mcp-test-server.mjs")], description: "Documentation of the libraries this project uses", agents: ["planner", "implementer"] });
  const rt = await createFactoryPiRuntime(loadConfig({ LLM_BASE_URL: mock.baseUrl, LLM_API_KEY: "demo-key-not-secret-0000", LLM_MODEL_ID: "scripted-demo-model", LLM_PROVIDER: "demo", FACTORY_HOME: home, LLM_RETRY_MAX: "0", FACTORY_SANDBOX: "host" }));
  const manager = new RunManager(rt, { maxConcurrent: 4, runDefaults: { maxReviewRounds: 1 } });
  const srv = await startServer({ manager, webDir: resolve(here, "../../web/dist"), port: Number(process.env.PORT ?? 4318) });
  const repo = await materializeFixture(EVAL_ROOT, "node-shop");

  const start = async (task: string) => {
    const id = manager.start({ source: repo, task });
    await manager.wait(id);
    return id;
  };
  const pushed = await start("[multi] Add a pct/pad format helper module and an initials text helper.");
  const s = await approveCommits(loadRunState(join(home, "runs", pushed)));
  await pushRun(s.state, grantPushApproval(s.state, "demo"));
  const awaiting = await start("[multi] Add a pct/pad format helper module and an initials text helper (second copy for review).");
  const asking = await start("[ask] Customers need refunds for cancelled orders, with a refund notification.");
  const escalated = await start("[escalate] Add a pct() helper for discount labels.");
  const assuming = await start("[assume] Add a pct() helper for the order summary.");

  const ids = { pushed, awaiting, asking, escalated, assuming };
  writeFileSync(join(home, "demo.json"), JSON.stringify({ url: srv.url, repo, ids }, null, 2));
  console.log(JSON.stringify({ url: srv.url, home, ids }));
  console.log(`Demo UI: ${srv.url}   (scripted model; Ctrl+C to stop)`);
  await new Promise<void>((done) => process.once("SIGINT", () => done()));
  await srv.close();
  await mock.close();
}

void main();
