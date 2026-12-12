/**
 * Every unit of work is its own commit (also for single-unit tiers), and runs write fixed-format status
 * reports every few minutes and at the end.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ReportState, runTask, sendHeartbeat, type Heartbeat, type RunEvent, type StatusReport } from "@factory/orchestrator";
import { BRIEF, TASK, closeMock, goodImplementer, setup, submit, type Conversation } from "./harness.ts";

afterEach(closeMock);

/** First review finds a problem; the fixer documents slugify; the second review is clean. */
function withOneCorrection() {
  let reviews = 0;
  return (c: Conversation) => {
    if (c.role === "triage") return submit(BRIEF);
    if (c.role === "reviewer") {
      reviews++;
      const ids = [...c.lastUser.matchAll(/^- (R\d+):/gm)].map((m) => m[1]!);
      const coverage = ids.map((id) => ({ requirementId: id, status: "covered", evidence: "diff" }));
      if (reviews === 1) return submit({ findings: [{ concern: "conventions", severity: "major", file: "src/strings.js", problem: "slugify's trimming is undocumented", suggestedFix: "add a comment" }], coverage });
      return submit({ findings: [], coverage });
    }
    if (/Reviewers found problems/.test(c.lastUser)) {
      if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: "export function slugify(title) {", newText: "// Trims leading and trailing hyphens.\nexport function slugify(title) {" }] } }] };
      return submit({ unitId: "review-1", status: "done", filesChanged: ["src/strings.js"], summary: "documented slugify", testsAddedOrUpdated: [] });
    }
    return goodImplementer(c);
  };
}

describe("units of work → commits, and status reports", { timeout: 120_000 }, () => {
  it("commits a routine task's unit and its review-correction round separately, and reports status", async () => {
    const s = await setup(withOneCorrection(), "node-strings", ["reviewer"], { FACTORY_TEAM: "agent-grid", LLM_PRICE_INPUT: "1000", LLM_PRICE_OUTPUT: "2000" });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, reportEveryMs: 250 });

    expect(r.status, r.error).toBe("committed");
    expect(r.tier).toBe("routine");
    // One commit per unit of work, even for a single-unit tier: U1, then the correction round R1.
    expect(r.units?.map((u) => u.unitId)).toEqual(["U1", "R1"]);
    expect(r.commitPlan?.commits.map((c) => c.unitIds)).toEqual([["U1"], ["R1"]]);
    expect(r.commitShas).toHaveLength(2);

    // Cost comes from the configured prices (100 input + 20 output tokens per mock call).
    expect(r.usage.costUsd).toBeGreaterThan(0);

    const reports = JSON.parse(readFileSync(join(r.runDir, "artifacts", "status_reports.json"), "utf8")) as StatusReport[];
    expect(reports.length).toBeGreaterThanOrEqual(2); // at least one periodic report, plus the final one
    expect(reports.filter((x) => x.final)).toHaveLength(1);
    const final = reports.at(-1)!;
    expect(final.final).toBe(true);
    const lines = final.text.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[0]).toMatch(/^# status · team agent-grid · \d\d:\d\d$/);
    expect(lines[1]).toMatch(/^task: 1 of 1 done · Strip leading and trailing hyphens/);
    expect(lines[2]).toBe("station: done · committed");
    expect(lines[3]).toMatch(/^tests: (\d+) of \1 passing$/); // node --test summary, all passing at the end
    expect(lines[4]).toBe("commits: 2 so far");
    expect(lines[5]).toMatch(/^cost: \$\d+\.\d\d so far$/);
    expect(lines[6]).toBe("stuck on: nothing");
    // Reports also go out live, on the event stream.
    expect(s.events.filter((e) => e.type === "report").length).toBe(reports.length);
    const periodic = reports.find((x) => !x.final)!;
    expect(periodic.text).toMatch(/^station: \S/m);
  });

  it("says the cost is unknown until prices are configured", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)), "node-strings", [], { FACTORY_REPORT_EVERY_MIN: "0" });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });
    expect(r.status, r.error).toBe("committed");
    const reports = s.events.filter((e): e is Extract<RunEvent, { type: "report" }> => e.type === "report");
    expect(reports).toHaveLength(1); // FACTORY_REPORT_EVERY_MIN=0: final report only
    expect(reports[0]!.report.text).toMatch(/^cost: unknown \(set LLM_PRICE_INPUT and LLM_PRICE_OUTPUT\)$/m);
    expect(reports[0]!.report.text).toMatch(/^# status · team [\w.-]+ · \d\d:\d\d$/m); // repository name by default
  });
});

describe("factory floor heartbeats", { timeout: 120_000 }, () => {
  const TOKEN = "ft_test_0123456789abcdef";

  it("sends every status report as a heartbeat and records on each report that it arrived", async () => {
    const sent: { url: string; auth: string | null; beat: Heartbeat }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), beat: JSON.parse(String(init?.body)) as Heartbeat });
      return new Response("{}", { status: 202 });
    }) as typeof fetch;
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)), "node-strings", [], {
      FACTORY_REPORT_EVERY_MIN: "0",
      FACTORY_FLOOR_URL: "https://floor.example.com/v1/events",
      FACTORY_FLOOR_TOKEN: TOKEN,
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, heartbeatFetch: fakeFetch });
    expect(r.status, r.error).toBe("committed");

    expect(sent).toHaveLength(1); // final report only (FACTORY_REPORT_EVERY_MIN=0)
    expect(sent[0]!.url).toBe("https://floor.example.com/v1/events");
    expect(sent[0]!.auth).toBe(`Bearer ${TOKEN}`);
    const beat = sent[0]!.beat;
    expect(beat).toMatchObject({ type: "heartbeat", status: "done", human_interventions: 0 });
    expect(beat.stages[0]).toBe("preflight");
    expect(beat.stages).toContain(beat.stage); // the floor only accepts a stage it was told about
    expect(beat.now).toMatch(/^Run committed/);
    expect(beat.tests.failed).toBe(0);
    expect(beat.tests.passed).toBeGreaterThan(0);
    expect(beat.usage.by_model).toEqual([{ model: "m", input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens }]);

    // The report carries the heartbeat's result (saved and re-emitted for the UI's green dot).
    const reports = JSON.parse(readFileSync(join(r.runDir, "artifacts", "status_reports.json"), "utf8")) as StatusReport[];
    expect(reports.at(-1)!.heartbeat).toMatchObject({ ok: true, status: 202 });
    const emitted = s.events.filter((e): e is Extract<RunEvent, { type: "report" }> => e.type === "report");
    expect(emitted.at(-1)!.report.heartbeat?.ok).toBe(true);
    // The token never reaches the run's files.
    expect(readFileSync(join(r.runDir, "events.jsonl"), "utf8")).not.toContain(TOKEN);
  });

  it("reports a rejected or unreachable endpoint without throwing, and never echoes the token", async () => {
    const beat: Heartbeat = { type: "heartbeat", stage: "implement", stages: ["implement"], status: "working", now: "x", tests: { passed: 1, failed: 0 }, human_interventions: 0, usage: { by_model: [] } };
    const cfg = { url: "https://floor.example.com/v1/events", token: TOKEN };
    const rejected = await sendHeartbeat(cfg, beat, { fetchImpl: (async () => new Response(`bad token ${TOKEN}`, { status: 401 })) as typeof fetch });
    expect(rejected).toMatchObject({ ok: false, status: 401 });
    expect(rejected.error).toMatch(/^HTTP 401: bad token \*\*\*$/);
    const down = await sendHeartbeat(cfg, beat, { fetchImpl: (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch });
    expect(down).toMatchObject({ ok: false, error: "connect ECONNREFUSED" });
  });
});

describe("ReportState", () => {
  it("tracks the station, test counts and what the run is stuck on", () => {
    const st = new ReportState(2);
    const ev = (e: RunEvent) => st.observe(e);
    ev({ type: "stage", stage: "implement", status: "start", detail: "U3 Clean costs" });
    expect(st.station).toBe("code");
    ev({ type: "stage", stage: "validate", status: "start", detail: "U3" });
    expect(st.station).toBe("test");
    ev({ type: "check", label: "baseline", result: { id: "test", kind: "test", command: "npm test", ok: false, durationMs: 1, tests: { passed: 0, failed: 9, total: 9 } } });
    expect(st.testsLine()).toBe("not run yet"); // baseline runs are the old code, not progress
    ev({ type: "check", label: "U3-attempt0", result: { id: "test", kind: "test", command: "npm test", ok: false, durationMs: 1, tests: { passed: 14, failed: 2, total: 16 } } });
    expect(st.testsLine()).toBe("14 of 16 passing");
    ev({ type: "stage", stage: "validate", status: "failed", detail: "U3: new failures in test" });
    ev({ type: "stage", stage: "implement", status: "start", detail: "U3 fix attempt 1" });
    expect(st.stuckLine()).toBe("U3 test failing (fix attempt 1 of 2)");
    ev({ type: "rate_limited", role: "implementer", waitMs: 30_000, attempt: 1 });
    expect(st.stuckLine()).toBe("provider rate limit, retrying in 30s");
    ev({ type: "agent", event: { type: "turn", role: "implementer", stopReason: "toolUse", contextTokens: 1, outputTokens: 1, contextWindow: 10 } });
    ev({ type: "stage", stage: "validate", status: "done", detail: "U3: no new failures" });
    expect(st.stuckLine()).toBe("nothing");
  });
});
