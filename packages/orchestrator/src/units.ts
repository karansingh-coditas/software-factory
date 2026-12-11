/**
 * Work-unit execution loop (BLUEPRINT §8.2). For each unit in order:
 *   context pack → implement → validate against baseline → (analyse failure → fix) × budget → snapshot.
 * A unit that cannot be made to pass within budget is rolled back to the last good snapshot and the
 * run escalates: half-finished units never leak into later units or into a commit.
 */
import type { FixTask, Plan, TaskBrief, UnitResult, WorkUnit } from "@factory/core";
import {
  analystSpec,
  buildContextPack,
  createRunCheckTool,
  implementerSpec,
  renderAnalysisPrompt,
  renderContext,
  renderContextPack,
  renderFixPrompt,
  renderFixTasksPrompt,
  renderUnitPrompt,
  selectContext,
} from "@factory/agents";
import { changedBetween, diffBetween, git, restoreWorkspace, revParse, snapshotWorkspace, type Snapshot } from "@factory/git";
import { compareToBaseline, passed, type CheckRun, type CommandResult, type ValidationVerdict } from "@factory/validation";
import { assertWorkspaceIntact, type RunContext } from "./context.ts";
import { contextBudgetChars, type UnitOutcome } from "./types.ts";
import type { Folded } from "./replan.ts";

export interface UnitsResult {
  ok: boolean;
  outcomes: UnitOutcome[];
  /** Commit of the last good snapshot (the base commit if no unit completed). */
  head: string;
  /** The plan and brief as executed: different from the input when a change request was folded in. */
  plan?: Plan;
  brief?: TaskBrief;
  verdict?: ValidationVerdict;
  lastRun?: CheckRun;
  error?: string;
}

function failingResults(run: CheckRun, verdict: ValidationVerdict): CommandResult[] {
  return run.results.filter((r) => verdict.newFailures.some((f) => f.id === r.id));
}

/** Called at each checkpoint (before a unit, and after the last) when a change request is not in the plan yet. */
export type OnChanges = (state: { plan: Plan; brief: TaskBrief; outcomes: readonly UnitOutcome[]; remaining: readonly WorkUnit[] }) => Promise<Folded | undefined>;

export async function executeUnits(
  ctx: RunContext,
  args: {
    task: string;
    brief: TaskBrief;
    plan: Plan;
    explorerRelated: string[];
    explorerNotes?: string;
    /** A unit already done before planning (a new project's scaffold, U0). */
    start?: UnitOutcome;
    /** Continue after earlier work (a change request folded in after the planned units): its units, then `units`. */
    resume?: { head: string; outcomes: UnitOutcome[] };
    /** Units to run (default: all of plan.units). */
    units?: WorkUnit[];
    /** Fold mid-run change requests into the remaining units. */
    onChanges?: OnChanges;
  },
): Promise<UnitsResult> {
  const { ws, rk, profile, checks = [], baseline } = ctx;
  if (!rk || !profile || !baseline || !ctx.baseSha) throw new Error("executeUnits called before analysis");
  const budget = contextBudgetChars(ctx.rt.config.llm.contextWindow);
  const maxFix = ctx.opts.maxFixAttempts ?? 2;
  const checkKinds = checks.map((c) => c.id);
  const runCheckTool = createRunCheckTool({
    workspaceDir: ws,
    commands: checks,
    timeoutMs: ctx.checkTimeoutMs,
    knownSecrets: ctx.rt.knownSecrets,
    failedBeforeChange: async (cmd) => !passed(await baseline.resultFor(cmd)),
    exec: ctx.exec,
    wrap: ctx.withToolingDetection,
    onRun: (kind, ok) => ctx.emit({ type: "info", message: `agent ran ${kind}: ${ok ? "pass" : "fail"}` }),
  });

  const outcomes: UnitOutcome[] = args.resume ? [...args.resume.outcomes] : args.start ? [args.start] : [];
  let plan = args.plan;
  let brief = args.brief;
  const done: { unit: WorkUnit; summary: string }[] = outcomes
    .filter((o) => o.status === "done")
    .flatMap((o) => {
      const u = plan.units.find((x) => x.id === o.unitId);
      return u ? [{ unit: u, summary: o.result?.summary ?? o.title }] : [];
    });
  let head = args.resume ? args.resume.head : args.start?.snapshot ? (await revParse(ws, args.start.snapshot))! : ctx.baseSha;
  let verdict: ValidationVerdict | undefined;
  let lastRun: CheckRun | undefined;
  const p1 = ctx.opts.contextStrategy === "p1";
  const queue = [...(args.units ?? plan.units)];

  for (;;) {
    // ── Checkpoint: the workspace is exactly `head` here, so a change can safely reshape what is left.
    if (args.onChanges && ctx.changes.notInPlan().length) {
      const folded = await args.onChanges({ plan, brief, outcomes, remaining: queue });
      if (folded) {
        plan = folded.plan;
        brief = folded.brief;
        queue.splice(0, queue.length, ...folded.remaining);
      }
    }
    const unit = queue.shift();
    if (!unit) {
      delete ctx.progress.current;
      break;
    }
    // Status reports: "task: 3 of 7 · <title>" (the total grows when a change or a milestone adds units).
    ctx.progress.total = ctx.progress.done + queue.length + 1;
    ctx.progress.current = { id: unit.id, title: unit.title };
    const label = `${unit.id} ${unit.title}`;
    const priorFiles = outcomes.flatMap((o) => o.files.map((f) => f.path));
    const query = `${unit.title}\n${unit.intent}\n${unit.acceptanceCriteria.map((c) => c.text).join("\n")}\n${brief.summary}`;
    const existingTargets = unit.targetFiles;
    let contextText: string;
    if (p1) {
      contextText = renderContext(selectContext(ws, profile, query, budget));
    } else {
      const pack = buildContextPack(ws, rk, { query, budgetChars: budget, targets: existingTargets, related: [...args.explorerRelated, ...priorFiles] });
      ctx.save(`context_pack_${unit.id}.json`, { chars: pack.chars, files: pack.files.map((f) => ({ path: f.path, origin: f.origin, sliced: f.sliced, chars: f.content.length })), mapFiles: pack.mapFiles });
      contextText = renderContextPack(pack);
    }

    const lessonText = ctx.lessonsFor(`${query}\n${[...unit.targetFiles, ...unit.newFiles].join("\n")}`);
    let prompt = renderUnitPrompt({ task: args.task, brief, plan, unit, done, context: `${lessonText}${contextText}`, checkKinds, ...(args.explorerNotes ? { explorerNotes: args.explorerNotes } : {}) });
    let attempts = 0;
    let unitResult: UnitResult | undefined;
    let ok = false;

    for (let attempt = 0; attempt <= maxFix; attempt++) {
      attempts = attempt + 1;
      ctx.emit({ type: "stage", stage: "implement", status: "start", detail: attempt === 0 ? label : `${unit.id} fix attempt ${attempt}` });
      const impl = await ctx.agent(implementerSpec, prompt, [runCheckTool]);
      // A baseline check the agent triggered may have lost the change: never continue on the base tree.
      assertWorkspaceIntact(ctx);
      if (impl.ok) {
        unitResult = impl.value;
        ctx.save(`unit_${unit.id}_attempt${attempt}.json`, impl.value);
        ctx.emit({ type: "stage", stage: "implement", status: "done", detail: `${unit.id} ${impl.value.status}: ${impl.value.summary.slice(0, 160)}` });
      } else {
        ctx.emit({ type: "stage", stage: "implement", status: "failed", detail: `${unit.id}: ${impl.reason}${impl.error ? `: ${impl.error}` : ""}` });
        if (impl.reason === "error" && impl.errorKind !== "rate_limit") {
          await restoreWorkspace(ws, head);
          return { ok: false, outcomes, head, plan, brief, error: `Implementer failed on ${unit.id}: ${impl.error}` };
        }
      }

      ctx.emit({ type: "stage", stage: "validate", status: "start", detail: unit.id });
      ({ run: lastRun, verdict } = await ctx.validate(`${unit.id}-attempt${attempt}`, { scope: "changed" }));
      ctx.save(`validation_${unit.id}_attempt${attempt}.json`, { verdict, results: lastRun.results });
      ctx.emit({ type: "stage", stage: "validate", status: verdict.ok ? "done" : "failed", detail: verdict.ok ? `${unit.id}: no new failures` : `${unit.id}: new failures in ${verdict.newFailures.map((f) => f.id).join(", ")}` });
      if (verdict.ok) {
        ok = true;
        break;
      }
      if (attempt === maxFix) break;

      // Diagnose before fixing: precise fix tasks beat raw runner output for small models.
      const failures = failingResults(lastRun, verdict);
      let tasks: FixTask[] | undefined;
      if (ctx.opts.failureAnalysis !== false) {
        ctx.emit({ type: "stage", stage: "analyze_failure", status: "start", detail: unit.id });
        await ctx.cleanTooling();
        const diff = await currentDiff(ctx, head);
        const analysis = await ctx.agent(analystSpec(ws), renderAnalysisPrompt({ unit, failures, diff, maxChars: Math.floor(budget * 0.4) }));
        assertWorkspaceIntact(ctx);
        if (analysis.ok) {
          tasks = analysis.value.fixTasks;
          ctx.save(`analysis_${unit.id}_attempt${attempt}.json`, analysis.value);
          ctx.emit({ type: "stage", stage: "analyze_failure", status: "done", detail: tasks.map((t) => `${t.file}: ${t.problem}`).join(" | ").slice(0, 240) });
        } else {
          ctx.emit({ type: "stage", stage: "analyze_failure", status: "failed", detail: `${analysis.reason}; fixing from raw output` });
        }
      }
      prompt = tasks
        ? renderFixTasksPrompt({ unit, tasks, failures, attempt: attempt + 1, checkKinds })
        : renderFixPrompt({ brief, failures, attempt: attempt + 1, files: [...unit.targetFiles, ...unit.newFiles] });
      if (lessonText) prompt = `${prompt}\n\n${lessonText}`;
    }

    if (!ok) {
      // Roll the failed unit back so the workspace is exactly the last good state.
      await restoreWorkspace(ws, head);
      outcomes.push({ unitId: unit.id, title: unit.title, status: "failed", attempts, files: [], outOfScope: [], ...(unitResult ? { result: unitResult } : {}) });
      ctx.emit({ type: "warn", message: `${unit.id} still fails after ${attempts} attempt(s); rolled back to the last good snapshot` });
      return { ok: false, outcomes, head, plan, brief, ...(verdict ? { verdict } : {}), ...(lastRun ? { lastRun } : {}), error: `Unit ${unit.id} (${unit.title}) could not be made to pass: ${verdict?.newFailures.map((f) => f.id).join(", ")}` };
    }

    await ctx.cleanTooling();
    const snap: Snapshot = await snapshotWorkspace(ws, ctx.runId, unit.id, head, ctx.identity);
    const files = await changedBetween(ws, head, snap.commit);
    const declared = new Set([...unit.targetFiles, ...unit.newFiles]);
    const outOfScope = files.map((f) => f.path).filter((p) => !declared.has(p) && !isTestPath(p));
    if (outOfScope.length) ctx.emit({ type: "info", message: `${unit.id} also changed ${outOfScope.join(", ")} (outside its declared files; reviewers will check scope)` });
    const status = files.length ? "done" : "empty";
    if (status === "empty") ctx.emit({ type: "warn", message: `${unit.id} made no changes` });
    outcomes.push({ unitId: unit.id, title: unit.title, status, attempts, snapshot: snap.ref, files, outOfScope, ...(unitResult ? { result: unitResult } : {}) });
    done.push({ unit, summary: unitResult?.summary ?? "(no summary)" });
    head = snap.commit;
    ctx.progress.done++;
    if (status === "done") ctx.unitsCommitted++;
  }
  return { ok: true, outcomes, head, plan, brief, ...(verdict ? { verdict } : {}), ...(lastRun ? { lastRun } : {}) };
}

const isTestPath = (p: string) => /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/.test(p);

/** Diff of the working tree against a commit (via a throwaway snapshot so untracked files are included). */
export async function currentDiff(ctx: RunContext, base: string): Promise<string> {
  const tmp = await snapshotWorkspace(ctx.ws, ctx.runId, `tmp-${Date.now()}`, base, ctx.identity);
  try {
    return await diffBetween(ctx.ws, base, tmp.commit);
  } finally {
    await git(ctx.ws, ["update-ref", "-d", tmp.ref]);
  }
}
