/** Non-blocking questions: agents ask about crucial assumptions / knowledge gaps; the run never waits. */
import { afterEach, describe, expect, it } from "vitest";
import { ChangeInbox, QuestionBoard, QuestionRejected, runTask, type AskUserArgs, type RunEvent } from "@factory/orchestrator";
import { BRIEF, TASK, closeMock, goodImplementer, harness, parse, setup, submit, type Conversation } from "./harness.ts";

afterEach(closeMock);

const Q: AskUserArgs = {
  question: "Should slugify also strip leading hyphens, or only trailing ones?",
  context: "The bug report mentions trailing hyphens only; leading ones change existing URLs.",
  kind: "crucial_assumption",
  options: [
    { id: "both", label: "Strip both", tradeoffs: "Cleaner slugs; may change existing URLs" },
    { id: "trailing", label: "Only trailing", tradeoffs: "Smallest change" },
  ],
  recommendedOptionId: "both",
};

const tools = (c: Conversation) => c.req.body.tools?.map((t) => t.function.name) ?? [];

describe("QuestionBoard", () => {
  it("limits, merges duplicates, keeps defaults, and turns other answers into change requests", () => {
    const changes = new ChangeInbox();
    const board = new QuestionBoard(changes, { perStep: 2, perRun: 3 });
    expect(board.ask("planner", { ...Q, recommendedOptionId: "nope" }, 0).question).toBeUndefined(); // invalid recommendation
    const a = board.ask("planner", Q, 0);
    expect(a.question?.id).toBe("Q1");
    expect(a.reply).toMatch(/does not wait.*"Strip both"/);
    expect(board.ask("implementer", { ...Q, question: "Should slugify strip leading hyphens too, or only the trailing ones?" }, 0).reply).toMatch(/Already asked as Q1/);
    expect(board.ask("planner", { ...Q, question: "Which database?" }, 2).reply).toMatch(/limit for this step/);
    board.ask("planner", { ...Q, question: "Which database engine?" }, 0);
    board.ask("planner", { ...Q, question: "Which HTTP framework?" }, 0);
    expect(board.ask("planner", { ...Q, question: "Which logging library?" }, 0).reply).toMatch(/limit for this run/);

    // The recommended option only records the answer; another one becomes a change request.
    expect(board.answer("Q1", { optionId: "both" }, "me").answer).toMatchObject({ outcome: "kept_default", text: "Strip both" });
    expect(changes.all()).toHaveLength(0);
    const q2 = board.answer("Q2", { text: "postgres, please" }, "me");
    expect(q2.answer).toMatchObject({ outcome: "sent_as_change", changeId: "C1", text: "postgres, please" });
    expect(changes.all()[0]!.text).toMatch(/^Answer to Q2 \("Which database engine\?"\): postgres, please/);
    expect(() => board.answer("Q2", { optionId: "both" })).toThrow(/already answered/);
    expect(() => board.answer("Q3", { optionId: "nope" })).toThrow(/no option "nope"/);

    // Once the run stops taking changes, open questions close with their recommendation.
    changes.close("closed");
    expect(() => board.answer("Q3", { text: "something else" })).toThrow(QuestionRejected);
    board.close();
    expect(board.get("Q3")!.status).toBe("closed");
    expect(board.ask("planner", { ...Q, question: "One more?" }, 0).reply).toMatch(/run is finishing/);
  });
});

describe("questions in a run", { timeout: 120_000 }, () => {
  it("triage asks without stopping; a different answer mid-run reaches the run as a change and is folded in", async () => {
    let answered = false;
    let questions: QuestionBoard | undefined;
    const changes = new ChangeInbox();
    questions = new QuestionBoard(changes);
    const s = await setup((c) => {
      if (c.role === "triage") {
        if (c.toolResults.length === 0 && !c.lastUser.includes("Answer to Q1")) return { toolCalls: [{ name: "ask_user", args: Q }] };
        return submit(BRIEF);
      }
      if (c.role === "replanner") return submit({ approach: "Fix slugify.", units: [], notes: "The fix already strips only what the answer asks." });
      if (c.role === "implementer" && !answered) {
        answered = true;
        questions!.answer("Q1", { optionId: "trailing" }, "tester"); // the user disagrees while the run works
      }
      return goodImplementer(c);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent, changes, questions });

    expect(r.status, r.error).toBe("committed");
    const convs = harness.mock!.requests.map(parse);
    // Triage had the tool and the rules; reviewers have neither.
    const triage = convs.find((c) => c.role === "triage")!;
    expect(tools(triage)).toContain("ask_user");
    expect(triage.lastUser).toContain("## Asking the user");
    for (const c of convs.filter((x) => x.role === "reviewer")) expect(tools(c)).not.toContain("ask_user");
    // The run did not wait: triage got "continue with the recommendation" and went on.
    expect(convs.some((c) => c.role === "triage" && c.toolResults.some((t) => /Recorded as Q1.*does not wait/.test(t)))).toBe(true);

    expect(r.askedQuestions?.[0]).toMatchObject({ id: "Q1", role: "triage", status: "answered", answer: { optionId: "trailing", outcome: "sent_as_change", changeId: "C1", actor: "tester" } });
    expect(r.changes?.[0]?.text).toMatch(/^Answer to Q1/);
    expect(r.changes?.[0]?.appliedAt).toBeTruthy(); // folded into the brief and plan like any change
    const actions = s.events.filter((e): e is Extract<RunEvent, { type: "question" }> => e.type === "question").map((e) => e.action);
    expect(actions).toEqual(["asked", "answered"]);
  });

  it("closes unanswered questions with the recommendation when the run finishes", async () => {
    const s = await setup((c) => {
      if (c.role === "triage") return c.toolResults.length === 0 ? { toolCalls: [{ name: "ask_user", args: Q }] } : submit(BRIEF);
      return goodImplementer(c);
    });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });
    expect(r.status, r.error).toBe("committed");
    expect(r.askedQuestions?.[0]).toMatchObject({ id: "Q1", status: "closed" });
    expect(r.askedQuestions?.[0]?.answer).toBeUndefined();
  });

  it("FACTORY_QUESTIONS_PER_RUN=0 turns asking off: agents get no ask_user tool", async () => {
    const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)), "node-strings", [], { FACTORY_QUESTIONS_PER_RUN: "0" });
    const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt, onEvent: s.onEvent });
    expect(r.status, r.error).toBe("committed");
    for (const c of harness.mock!.requests.map(parse)) expect(tools(c)).not.toContain("ask_user");
  });
});
