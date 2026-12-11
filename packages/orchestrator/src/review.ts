/**
 * Review and correction loop (BLUEPRINT §9.3):
 *   review (per concern) → normalise findings → blocking/major? → fixer → re-validate → re-review …
 * Bounded by maxReviewRounds. A correction that breaks checks is rolled back, never kept.
 */
import { isSingleUnitTier, type Plan, type ReviewFinding, type TaskBrief, type Tier } from "@factory/core";
import {
  createRunCheckTool,
  implementerSpec,
  normalizeFindings,
  renderFindingsFixPrompt,
  renderReviewPrompt,
  reviewerSpec,
  type ReviewPass,
} from "@factory/agents";
import { changedBetween, restoreWorkspace, snapshotWorkspace } from "@factory/git";
import { renderConventions } from "@factory/repo-intel";
import { compareToBaseline, passed, type CheckRun, type ValidationVerdict } from "@factory/validation";
import { assertWorkspaceIntact, type RunContext } from "./context.ts";
import { currentDiff } from "./units.ts";
import { contextBudgetChars, type ReviewSummary, type UnitOutcome } from "./types.ts";

export function reviewPasses(tier: Tier): ReviewPass[] {
  if (isSingleUnitTier(tier)) return ["combined"];
  if (tier === "moderate") return ["requirements", "correctness", "tests"];
  return ["requirements", "correctness", "conventions", "tests"];
}

const actionable = (f: ReviewFinding) => f.severity === "blocking" || f.severity === "major";
const key = (f: ReviewFinding) => `${f.concern}|${f.file ?? ""}|${f.requirementId ?? ""}|${f.problem.slice(0, 60)}`;

export interface ReviewOutcome {
  summary: ReviewSummary;
  head: string;
  verdict?: ValidationVerdict;
  lastRun?: CheckRun;
  /** Stopped early: a change request arrived, so this review targets work that is about to change. */
  superseded?: boolean;
  /** Each kept correction round as a unit of work (its own commit), in order. */
  corrections: UnitOutcome[];
}

export async function reviewAndCorrect(
  ctx: RunContext,
  args: { brief: TaskBrief; plan: Plan; tier: Tier; head: string; newFiles: string[]; /** Diff base (default: the run's base); a milestone reviews only its own changes. */ base?: string; /** Artifact name prefix, e.g. "M2_". */ label?: string; /** Prefix of correction unit ids, e.g. "M2-". */ idPrefix?: string },
): Promise<ReviewOutcome> {
  const { ws, baseline, checks = [] } = ctx;
  if (!baseline || !ctx.baseSha || !ctx.rk) throw new Error("review called before analysis");
  const maxRounds = ctx.opts.maxReviewRounds ?? 2;
  const budget = contextBudgetChars(ctx.rt.config.llm.contextWindow);
  const conventions = renderConventions(ctx.rk.conventions);
  const runCheckTool = createRunCheckTool({ workspaceDir: ws, commands: checks, timeoutMs: ctx.checkTimeoutMs, knownSecrets: ctx.rt.knownSecrets, failedBeforeChange: async (cmd) => !passed(await baseline.resultFor(cmd)), exec: ctx.exec, wrap: ctx.withToolingDetection });

  let passes = reviewPasses(args.tier);
  let head = args.head;
  let firstActionable = 0;
  let latest: ReviewFinding[] = [];
  let notes: ReviewFinding[] = [];
  let verdict: ValidationVerdict | undefined;
  let lastRun: CheckRun | undefined;
  let round = 0;
  let superseded = false;
  const corrections: UnitOutcome[] = [];
  // A change request not yet in the plan makes this review stale: stop, so the caller folds it in and
  // reviews the changed work instead (never correct toward requirements the user just changed).
  const stale = () => {
    if (!ctx.changes.notInPlan().length) return false;
    superseded = true;
    ctx.emit({ type: "info", message: `change request ${ctx.changes.notInPlan().map((c) => c.id).join(", ")} arrived: stopping this review to fold it in first` });
    return true;
  };

  for (; ; round++) {
    if (stale()) break;
    ctx.emit({ type: "stage", stage: "review", status: "start", detail: `round ${round + 1}: ${passes.join(", ")}` });
    await ctx.cleanTooling();
    const base = args.base ?? ctx.baseSha;
    const diff = await currentDiff(ctx, base);
    const files = (await changedBetween(ws, base, head)).map((f) => f.path);
    const prompt = renderReviewPrompt({ brief: args.brief, plan: args.plan, conventions, diff, files, maxDiffChars: Math.floor(budget * 0.6) });

    const found: ReviewFinding[] = [];
    const passesWithIssues = new Set<ReviewPass>();
    for (const pass of passes) {
      if (ctx.changes.notInPlan().length) break;
      const out = await ctx.agent(reviewerSpec(pass, args.brief), prompt);
      assertWorkspaceIntact(ctx);
      if (!out.ok) {
        ctx.emit({ type: "warn", message: `reviewer ${pass} produced no review (${out.reason}); skipping that concern this round` });
        continue;
      }
      const normalized = normalizeFindings(ws, out.value, args.newFiles);
      ctx.save(`${args.label ?? ""}review_r${round + 1}_${pass}.json`, { raw: out.value, normalized });
      if (normalized.some(actionable)) passesWithIssues.add(pass);
      found.push(...normalized);
    }
    // De-duplicate across passes.
    const unique = [...new Map(found.map((f) => [key(f), f])).values()];
    for (const f of unique) ctx.emit({ type: "finding", round: round + 1, finding: f });
    latest = unique.filter(actionable);
    notes = unique.filter((f) => !actionable(f));
    if (round === 0) firstActionable = latest.length;
    ctx.emit({ type: "stage", stage: "review", status: latest.length ? "failed" : "done", detail: latest.length ? `${latest.length} blocking/major finding(s)` : `no blocking or major findings${notes.length ? ` (${notes.length} minor)` : ""}` });

    if (stale() || latest.length === 0 || round >= maxRounds) break;

    // ── Correction ──
    ctx.emit({ type: "stage", stage: "correct", status: "start", detail: `round ${round + 1}: ${latest.length} finding(s)` });
    const before = head;
    const fix = await ctx.agent(implementerSpec, renderFindingsFixPrompt({ brief: args.brief, findings: latest, round: round + 1, checkKinds: checks.map((c) => c.id) }), [runCheckTool]);
    // A baseline check the fixer triggered may have lost the change: never continue on the base tree.
    assertWorkspaceIntact(ctx);
    if (!fix.ok) ctx.emit({ type: "warn", message: `fixer produced no result (${fix.reason})` });
    ({ run: lastRun, verdict } = await ctx.validate(`review-fix-r${round + 1}`, { scope: "changed" }));
    if (!verdict.ok) {
      // Never keep a correction that breaks checks.
      await restoreWorkspace(ws, before);
      ctx.emit({ type: "stage", stage: "correct", status: "failed", detail: `correction broke ${verdict.newFailures.map((f) => f.id).join(", ")}; rolled back` });
      ({ run: lastRun, verdict } = await ctx.validate(`review-rollback-r${round + 1}`, { scope: "changed" }));
      break;
    }
    await ctx.cleanTooling();
    // Each correction round is a unit of work of its own (R1, R2, ... numbered across the run).
    const id = `${args.idPrefix ?? ""}R${++ctx.correctionRounds}`;
    const snap = await snapshotWorkspace(ws, ctx.runId, id, head, ctx.identity);
    const changed = await changedBetween(ws, head, snap.commit);
    if (changed.length) {
      corrections.push({ unitId: id, title: `Address review findings (round ${round + 1})`, status: "done", attempts: 1, snapshot: snap.ref, files: changed, outOfScope: [], ...(fix.ok ? { result: fix.value } : {}) });
      ctx.unitsCommitted++;
    }
    head = snap.commit;
    ctx.emit({ type: "stage", stage: "correct", status: "done", detail: fix.ok ? fix.value.summary.slice(0, 160) : "applied" });
    // Re-review: concerns that raised issues, plus requirements (fixes can regress coverage).
    passes = [...new Set<ReviewPass>([...passesWithIssues, isSingleUnitTier(args.tier) ? "combined" : "requirements"])];
  }

  return {
    summary: { rounds: round + 1, resolved: Math.max(0, firstActionable - latest.length), remaining: latest, notes },
    head,
    ...(verdict ? { verdict } : {}),
    ...(lastRun ? { lastRun } : {}),
    ...(superseded ? { superseded } : {}),
    corrections,
  };
}
