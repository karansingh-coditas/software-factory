/** P8: metrics from run files, per model / repository / agent role. */
import { afterEach, describe, expect, it } from "vitest";
import { computeStats, outcomeOf, runTask } from "@factory/orchestrator";
import { BRIEF, TASK, closeMock, goodImplementer, setup, submit, unit } from "./harness.ts";

afterEach(closeMock);

describe("metrics", { timeout: 120_000 }, () => {
  it("counts outcomes, cost and per-role usage across runs, from the run files alone", async () => {
    let n = 0;
    const s = await setup((c) => {
      if (c.role === "triage") {
        n++;
        return submit(BRIEF);
      }
      // Run 2's implementer changes nothing → no_changes (finished, not delivered).
      return n === 2 ? unit([], "blocked") : goodImplementer(c);
    }, "node-strings", [], { LLM_MODEL_ID_TRIAGE: "small-model" });
    const r1 = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
    const r2 = await runTask({ source: s.source, task: TASK, rt: s.rt });
    expect([r1.status, r2.status]).toEqual(["committed", "no_changes"]);
    expect(r1.usage.byRole?.triage).toMatchObject({ model: "small-model", calls: 1, failed: 0 });
    expect(r1.usage.byRole?.implementer?.model).toBe("m");

    const st = computeStats(s.rt.config.homeDir);
    expect(st.total).toMatchObject({ runs: 2, decided: 2, delivered: 1, successRate: 0.5, escalated: 0 });
    expect(st.byModel.map((m) => m.key)).toEqual(["m"]);
    expect(st.byRepo[0]).toMatchObject({ key: "node-strings", runs: 2 });
    const triage = st.byRole.find((r) => r.role === "triage")!;
    expect(triage).toMatchObject({ model: "small-model", calls: 2 });
    expect(triage.avgInputTokens).toBeGreaterThan(0);
    expect(st.byRole.find((r) => r.role === "implementer")?.calls).toBe(2);
    // A later transition recorded in state.json (e.g. pushed) wins over the run's own end status.
    expect(outcomeOf("pushed")).toBe("delivered");
    expect(computeStats(s.rt.config.homeDir, { sinceDays: 1, now: new Date(Date.now() + 3 * 86_400_000) }).total.runs).toBe(0);
  });
});
