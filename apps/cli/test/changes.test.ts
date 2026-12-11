/**
 * Mid-run change requests end to end: a change sent while the run works reaches the running agent
 * (steer) or restarts it (interrupt), then is folded into the brief and the remaining plan.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChangeInbox, ChangeRejected, runTask, type RunEvent } from "@factory/orchestrator";
import { BRIEF, TASK, closeMock, goodImplementer, harness, parse, setup, submit, type Conversation, type MockTurn } from "./harness.ts";

afterEach(closeMock);

const CHANGE = "Also add a NOTES.md file that says slugify trims hyphens.";
const R2 = { id: "R2", text: "NOTES.md says that slugify trims hyphens", source: "user" };
const NOTES_UNIT = {
  id: "U2",
  title: "Add NOTES.md",
  intent: "Document that slugify trims hyphens.",
  targetFiles: [],
  newFiles: ["NOTES.md"],
  dependsOn: ["U1"],
  requirementIds: ["R2"],
  acceptanceCriteria: [{ id: "AC1", text: "NOTES.md exists", check: "review" }],
};

/** Triage that folds the change in once it sees it (in its prompt, or steered into its session). */
const triage = (c: Conversation): MockTurn => submit(allUser(c).includes("NOTES.md file") ? { ...BRIEF, requirements: [...BRIEF.requirements, R2] } : BRIEF);

/** U2 (from the replanner) writes NOTES.md. */
function notesImplementer(c: Conversation): MockTurn {
  if (c.toolResults.length === 0) return { toolCalls: [{ name: "write", args: { path: "NOTES.md", content: "slugify trims leading and trailing hyphens.\n" } }] };
  return submit({ unitId: "U2", status: "done", filesChanged: ["NOTES.md"], summary: "added NOTES.md", testsAddedOrUpdated: [] });
}

const allUser = (c: Conversation) => c.req.body.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
const changeEvents = (events: RunEvent[]) => events.filter((e): e is Extract<RunEvent, { type: "change" }> => e.type === "change");

describe("mid-run change requests", { timeout: 120_000 }, () => {
  it("steers a change into the running implementer, then re-triages and re-plans the remaining work", async () => {
    const inbox = new ChangeInbox();
    let sent = false;
    const s = await setup((c) => {
      if (c.role === "triage") return triage(c);
      if (c.role === "replanner") return submit({ approach: "Fix slugify, then document it.", units: [NOTES_UNIT], notes: "C1 adds documentation." });
      if (c.role === "implementer" && allUser(c).includes("YOUR UNIT: U2")) return notesImplementer(c);
      if (c.role === "implementer" && !sent) {
        sent = true;
        inbox.submit(CHANGE, { actor: "tester" }); // the user types while U1 is being implemented
      }
      return goodImplementer(c);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, changes: inbox });

    expect(r.status, r.error).toBe("committed");
    expect(r.filesChanged?.map((f) => f.path).sort()).toEqual(["NOTES.md", "src/strings.js"]);
    // The running implementer got the message inside its session (Pi steering).
    const reqs = harness.mock!.requests.map(parse);
    expect(reqs.some((c) => c.role === "implementer" && allUser(c).includes("[Change request C1 from the user"))).toBe(true);
    // Then the brief and the plan absorbed it: triage ran again, the replanner added U2.
    expect(reqs.filter((c) => c.role === "triage").length).toBeGreaterThanOrEqual(2);
    expect(r.brief?.requirements.map((x) => x.id)).toEqual(["R1", "R2"]);
    expect(r.plan?.units.map((u) => u.id)).toEqual(["U1", "U2"]);
    expect(r.units?.map((u) => `${u.unitId}:${u.status}`)).toEqual(["U1:done", "U2:done"]);
    // Reviewers judged the change against the updated requirements.
    expect(reqs.some((c) => c.role === "reviewer" && c.lastUser.includes("R2"))).toBe(true);

    const c1 = r.changes?.[0];
    expect(c1).toMatchObject({ id: "C1", text: CHANGE, actor: "tester", mode: "steer" });
    expect(c1?.appliedAt).toBeTruthy();
    expect(c1?.seenBy).toEqual(expect.arrayContaining(["implementer", "triage", "replanner"]));
    expect(changeEvents(s.events).map((e) => e.action)).toEqual(expect.arrayContaining(["received", "steering", "delivered", "applied"]));
    expect(s.events.some((e) => e.type === "stage" && e.stage === "replan" && e.status === "done")).toBe(true);
    const saved = JSON.parse(readFileSync(join(r.runDir, "artifacts", "change_requests.json"), "utf8"));
    expect(saved[0]).toMatchObject({ id: "C1", appliedAt: expect.any(String) });
    expect(existsSync(join(r.workspaceDir, "NOTES.md"))).toBe(true);

    // The run is over: it no longer takes changes.
    expect(() => inbox.submit("one more thing")).toThrow(ChangeRejected);
  });

  it("interrupts the running implementer and restarts it with the change (like Esc), keeping the run on track", async () => {
    const inbox = new ChangeInbox();
    let sent = false;
    const s = await setup((c) => {
      if (c.role === "triage") return triage(c);
      if (c.role === "replanner") return submit({ approach: "Fix slugify; the restarted unit already covers C1.", units: [], notes: "Nothing left." });
      if (c.role === "implementer" && !sent) {
        sent = true;
        inbox.submit(CHANGE, { mode: "interrupt" });
        return { toolCalls: [{ name: "read", args: { path: "src/strings.js" } }] };
      }
      if (c.role === "implementer" && c.lastUser.startsWith("NOTE: Your previous attempt")) {
        // Restarted: does the fix and the notes in one go.
        if (c.toolResults.length === 0) return { toolCalls: [{ name: "edit", args: { path: "src/strings.js", edits: [{ oldText: '.replace(/^-/, "");', newText: '.replace(/^-+|-+$/g, "");' }] } }] };
        if (c.toolResults.length === 1) return { toolCalls: [{ name: "write", args: { path: "NOTES.md", content: "slugify trims hyphens.\n" } }] };
        return submit({ unitId: "U1", status: "done", filesChanged: ["src/strings.js", "NOTES.md"], summary: "fixed and documented", testsAddedOrUpdated: [] });
      }
      return goodImplementer(c);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, changes: inbox });

    expect(r.status, r.error).toBe("committed");
    const restarted = harness.mock!.requests.map(parse).find((c) => c.role === "implementer" && c.lastUser.startsWith("NOTE: Your previous attempt"));
    expect(restarted?.lastUser).toContain(`C1: ${CHANGE}`);
    expect(changeEvents(s.events).some((e) => e.action === "interrupting")).toBe(true);
    expect(s.events.some((e) => e.type === "stage" && e.stage === "replan" && e.status === "done" && /nothing left to do/.test(e.detail ?? ""))).toBe(true);
    expect(r.filesChanged?.map((f) => f.path).sort()).toEqual(["NOTES.md", "src/strings.js"]);
    expect(r.changes?.[0]?.appliedAt).toBeTruthy();
  });

  it("stops a review that a change made stale, implements the change, and reviews again", async () => {
    const inbox = new ChangeInbox();
    let reviews = 0;
    const s = await setup((c) => {
      if (c.role === "triage") return triage(c);
      if (c.role === "replanner") return submit({ approach: "Then document it.", units: [NOTES_UNIT], notes: "C1 adds docs." });
      if (c.role === "implementer" && allUser(c).includes("YOUR UNIT: U2")) return notesImplementer(c);
      if (c.role === "reviewer") {
        if (++reviews === 1) inbox.submit(CHANGE); // arrives while the first review runs
        const ids = [...c.lastUser.matchAll(/^- (R\d+):/gm)].map((m) => m[1]!);
        return submit({ findings: [], coverage: ids.map((id) => ({ requirementId: id, status: "covered", evidence: "diff" })) });
      }
      return goodImplementer(c);
    }, "node-strings", ["reviewer"]);
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, changes: inbox });

    expect(r.status, r.error).toBe("committed");
    expect(s.events.some((e) => e.type === "info" && /stopping this review to fold it in/.test(e.message))).toBe(true);
    expect(r.units?.map((u) => u.unitId)).toEqual(["U1", "U2"]);
    // The final review covered the new requirement.
    const reviewerPrompts = harness.mock!.requests.map(parse).filter((c) => c.role === "reviewer");
    expect(reviewerPrompts.length).toBeGreaterThanOrEqual(2);
    expect(reviewerPrompts.at(-1)!.lastUser).toContain("R2");
    expect(r.commitMessage ?? "").toBeTruthy();
    expect(r.changes?.[0]?.appliedAt).toBeTruthy();
  });

  it("folds a change sent during triage into the brief before planning", async () => {
    const inbox = new ChangeInbox();
    let triages = 0;
    const s = await setup((c) => {
      if (c.role === "triage") {
        // The first triage finishes without the change (it is sent as the result is submitted).
        if (++triages === 1) {
          inbox.submit(CHANGE);
          return submit(BRIEF);
        }
        return triage(c);
      }
      if (c.role === "replanner") return submit({ approach: "Fix and document.", units: [NOTES_UNIT], notes: "" });
      if (c.role === "implementer" && allUser(c).includes("YOUR UNIT: U2")) return notesImplementer(c);
      return goodImplementer(c);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, changes: inbox });
    expect(r.status, r.error).toBe("committed");
    // Steered into the triage session (re-prompted after its submit), so the very first brief has R2.
    expect(r.brief?.requirements.map((x) => x.id)).toEqual(["R1", "R2"]);
    expect(r.changes?.[0]?.seenBy).toContain("triage");
    expect(r.changes?.[0]?.appliedAt).toBeTruthy();
  });
});

describe("ChangeInbox", () => {
  it("validates, numbers and closes", () => {
    const inbox = new ChangeInbox();
    expect(() => inbox.submit("   ")).toThrow(ChangeRejected);
    expect(() => inbox.submit("x".repeat(5000))).toThrow(/under 4000/);
    const a = inbox.submit("first");
    const b = inbox.submit("second", { mode: "interrupt" });
    expect([a.id, b.id, b.mode]).toEqual(["C1", "C2", "interrupt"]);
    expect(inbox.closeIfSettled("closed")).toBe(false); // pending changes keep it open
    inbox.markSeen(["C1", "C2"], "triage");
    inbox.markSeen(["C1", "C2"], "replanner");
    expect(inbox.notInPlan()).toEqual([]);
    inbox.markApplied(["C1", "C2"]);
    expect(inbox.closeIfSettled("closed for test")).toBe(true);
    expect(() => inbox.submit("late")).toThrow("closed for test");
  });
});
