/**
 * Run pipeline (BLUEPRINT §2):
 *   PREPARE → ANALYZE (profile, install, baseline, index) → TRIAGE → tier → BRANCH → EXPLORE (large repos)
 *   → PLAN (tier M+) → UNITS (implement/validate/fix/snapshot each) → REVIEW ⇄ CORRECT → HYGIENE → COMMIT.
 *
 * Code decides what happens next; agents only produce typed artifacts. Nothing is ever pushed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plan, Tier } from "@factory/core";
import {
  buildContextPack,
  buildRepoKnowledge,
  buildRepoMapText,
  explorerSpec,
  plannerSpec,
  renderContext,
  renderContextPack,
  renderExplorePrompt,
  renderPlanPrompt,
  renderTriagePrompt,
  selectContext,
  singleUnitPlan,
  triageSpec,
  type ExplorationResult,
} from "@factory/agents";
import { changedBetween, cloneRepo, createWorkingBranch, factoryBranchName, git, inspectRepo, remoteUrl, revParse, snapshotWorkspace, stageAndDiff } from "@factory/git";
import { analyzeRepo, fileSize, isTestFile, renderConventions, type RepoProfile } from "@factory/repo-intel";
import { checkDiffHygiene, compareToBaseline, passed, runCommand, type CommandResult } from "@factory/validation";
import { chooseSandbox, SandboxRefused, type SandboxChoice } from "./sandboxing.ts";
import { audit } from "./audit.ts";
import { acquireProjectEnv, pruneProjectEnvs } from "./envs.ts";
import { credentialFor } from "./credentials.ts";
import { LessonStore } from "./lessons.ts";
import { learnFromRun } from "./learn.ts";
import { bootstrapEmptyRepo, type BootstrapOutcome } from "./bootstrap.ts";
import { milestoneGate, runMilestones, type MilestonesResult } from "./milestones.ts";
import type { RunContext } from "./context.ts";
import { createRunContext, RunCancelled } from "./context.ts";
import { reviewAndCorrect } from "./review.ts";
import { maxTier, tierFloor } from "./tiering.ts";
import { contextBudgetChars, DEFAULT_IDENTITY, newRunId, type RunMeta, type RunOptions, type RunResult, type RunStatus, type Stage, type UnitOutcome } from "./types.ts";
import { executeUnits } from "./units.ts";
import { approveCommits, prepareCommitPlan } from "./commits.ts";
import { saveRunState, type RunState } from "./state.ts";

export * from "./types.ts";
export { tierFloor, maxTier } from "./tiering.ts";
export { reviewPasses } from "./review.ts";
export * from "./state.ts";
export * from "./archive.ts";
export * from "./sandboxing.ts";
export * from "./envs.ts";
export * from "./audit.ts";
export * from "./credentials.ts";
export * from "./lessons.ts";
export * from "./learn.ts";
export * from "./scaffold.ts";
export * from "./milestones.ts";
export * from "./stats.ts";
export * from "./pullrequest.ts";
export * from "./followup.ts";
export * from "./commitplan.ts";
export * from "./commits.ts";
export * from "./push.ts";
export { composeCommits, renderMessage } from "./compose.ts";

export async function runTask(opts: RunOptions): Promise<RunResult> {
  const runId = opts.runId ?? newRunId();
  const runDir = join(opts.rt.config.homeDir, "runs", runId);
  for (const d of ["artifacts", "logs", "pi-sessions"]) mkdirSync(join(runDir, d), { recursive: true });
  try { pruneProjectEnvs(opts.rt.config.homeDir); } catch { /* best effort */ }
  const ctx = createRunContext({ opts, runId, runDir, identity: opts.identity ?? DEFAULT_IDENTITY });
  let result: RunResult;
  try {
    result = await runPipeline(ctx);
  } finally {
    ctx.projectEnv?.release();
  }
  // ── LEARN ── (after every run that got far enough to measure anything; never changes the outcome)
  if (ctx.lessons && result.status !== "cancelled" && !opts.signal?.aborted) {
    try {
      result.learning = await learnFromRun(ctx, result, ctx.lessons);
      ctx.save("lessons.json", result.learning);
      ctx.save("run_summary.json", { ...result, brief: undefined, plan: undefined });
    } catch (err) {
      ctx.emit({ type: "warn", message: `learning step failed (the run result is unaffected): ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return result;
}

async function runPipeline(ctx: RunContext): Promise<RunResult> {
  const { opts, runId, runDir } = ctx;
  const started = Date.now();
  const { ws, emit, save } = ctx;
  const secrets = opts.rt.knownSecrets;

  const result: RunResult = { runId, status: "failed", runDir, workspaceDir: ws, usage: ctx.usage, durationMs: 0 };
  const finish = (status: RunStatus, extra: Partial<RunResult> = {}): RunResult => {
    Object.assign(result, extra, { status, durationMs: Date.now() - started });
    save("run_summary.json", { ...result, brief: undefined, plan: undefined });
    return result;
  };
  const fail = (stage: Stage, error: string) => {
    emit({ type: "stage", stage, status: "failed", detail: error });
    return finish("failed", { error });
  };

  try {
    writeFileSync(join(runDir, "task.md"), opts.task.trim() + "\n");
    const meta: RunMeta = { runId, source: opts.source, task: opts.task.trim(), startedAt: new Date(started).toISOString(), ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}), ...(opts.trusted ? { trusted: true } : {}), model: opts.rt.config.llm.modelId, ...(Object.keys(opts.rt.config.llm.roleModelIds).length ? { roleModels: opts.rt.config.llm.roleModelIds } : {}) };
    writeFileSync(join(runDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");

    // ── PREPARE ──────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "prepare", status: "start", detail: opts.source });
    // Decide where the repository's scripts may run BEFORE fetching anything (BLUEPRINT §14.2).
    let choice: SandboxChoice;
    ctx.projectEnv = acquireProjectEnv(opts.rt.config.homeDir, opts.source, runId, join(runDir, "tools"));
    try {
      choice = await chooseSandbox({ hostToolDir: ctx.projectEnv.dir, source: opts.source, security: opts.rt.config.security, runDir, runId, ...(opts.trusted ? { trusted: true } : {}), ...(opts.containerEngine !== undefined ? { engine: opts.containerEngine } : {}) });
    } catch (e) {
      if (e instanceof SandboxRefused) {
        audit(opts.rt.config.homeDir, { action: "run.refused", runId, detail: { source: opts.source, reason: e.message } });
        return fail("prepare", e.message);
      }
      throw e;
    }
    audit(opts.rt.config.homeDir, { ...(opts.actor ? { actor: opts.actor } : {}), action: "run.start", runId, detail: { source: opts.source, sandbox: choice.sandbox.kind, trusted: choice.trusted, trustReason: choice.trustReason, ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}) } });
    ctx.exec.sandbox = choice.sandbox;
    if (choice.sandbox.kind === "host") {
      ctx.exec.toolDir = ctx.projectEnv.dir;
      if (!ctx.projectEnv.shared) emit({ type: "info", message: "another run is using this project's saved environment; this run installs into its own (slower)" });
    } else {
      ctx.projectEnv.release();
    }
    result.sandbox = choice.sandbox.kind;
    emit({ type: choice.sandbox.kind === "container" ? "info" : "warn", message: `repository scripts run in: ${choice.sandbox.describe}; source ${choice.trusted ? "trusted" : "untrusted"} (${choice.trustReason})` });
    const cloneAuth = credentialFor(opts.rt.config, opts.source);
    if (cloneAuth) audit(opts.rt.config.homeDir, { action: "credential.use", runId, detail: { for: "clone", username: cloneAuth.username } });
    await cloneRepo(opts.source, ws, cloneAuth);
    const gitState = await inspectRepo(ws);
    save("git_state.json", gitState);
    if (gitState.hasSubmodules) emit({ type: "warn", message: "Repository has submodules; they were not cloned and will not be modified." });
    if (gitState.usesLfs) emit({ type: "warn", message: "Repository uses Git LFS; large files may be pointers only." });
    result.defaultBranch = gitState.defaultBranch ?? undefined;
    let baseSha: string;
    let boot: Extract<BootstrapOutcome, { kind: "ready" }> | undefined;
    if (gitState.empty || !gitState.headSha) {
      emit({ type: "stage", stage: "prepare", status: "done", detail: "empty repository" });
      // ── BOOTSTRAP (empty repository) ──────────────────────────────────────
      const b = await bootstrapEmptyRepo(ctx, gitState.defaultBranch);
      if (b.kind === "failed") return fail("bootstrap", b.error);
      if (b.kind === "needs_input") return finish("needs_input", { questions: [b.question] });
      boot = b;
      baseSha = b.rootSha;
      result.branch = b.branch;
    } else {
      baseSha = gitState.headSha;
      emit({ type: "stage", stage: "prepare", status: "done", detail: `default branch ${gitState.defaultBranch} @ ${gitState.headSha.slice(0, 8)}` });
    }
    result.baseSha = baseSha;
    ctx.baseSha = baseSha;

    // ── ANALYZE ──────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "analyze", status: "start" });
    // Tool environments (Python venvs) live next to the workspace, never inside it.
    // Paths and platform as the commands will see them: POSIX /tools inside a container.
    const sb = choice.sandbox;
    const analyzeOpts = { toolDir: sb.paths.toolDir, platform: sb.paths.platform, ...(sb.kind === "container" ? { uv: true } : {}) };
    let profile: RepoProfile = analyzeRepo(ws, analyzeOpts);
    const projectList = profile.projects.map((p) => `${p.dir ? `${p.dir}/` : "(root)"} ${p.stack}${p.tool ? `/${p.tool}` : ""}`).join(", ");
    emit({ type: "info", message: `projects: ${projectList || "none detected"}; checks: ${profile.commands.filter((c) => c.kind !== "install").map((c) => c.id).join(", ") || "none"}` });
    const installs = profile.commands.filter((c) => c.kind === "install");
    // Different project directories install concurrently; commands within one directory stay ordered.
    const groups = new Map<string, typeof installs>();
    for (const install of installs) groups.set(install.cwd ?? "", [...(groups.get(install.cwd ?? "") ?? []), install]);
    for (const install of installs) emit({ type: "info", message: `installing dependencies${install.cwd ? ` in ${install.cwd}/` : ""}: ${install.command}` });
    await Promise.all([...groups.values()].map(async (group) => {
      for (const install of group) {
        const logName = `install-${install.id.replace(/[^\w.-]+/g, "_")}.log`;
        const r: CommandResult = await runCommand(install, { cwd: ws, timeoutMs: opts.installTimeoutMs ?? 15 * 60_000, logPath: join(ctx.logs, logName), knownSecrets: secrets, ...ctx.exec, phase: "install" });
        emit({ type: "check", label: "install", result: { id: install.id, kind: "install", command: r.command, ok: passed(r), durationMs: r.durationMs } });
        if (!passed(r)) emit({ type: "warn", message: `dependency install failed for ${install.id} (exit ${r.exitCode}); its checks will likely fail. See logs/${logName}` });
      }
    }));
    if (installs.length) profile = analyzeRepo(ws, analyzeOpts); // installs may generate files that change discovery
    save("repo_profile.json", profile);
    ctx.profile = profile;
    if (opts.learn !== "off") {
      ctx.lessons = new LessonStore(opts.rt.config.homeDir, opts.source, [...new Set(profile.projects.map((p) => p.stack))]);
      const known = ctx.lessons.all().length;
      if (known) emit({ type: "info", message: `${known} lesson(s) known from earlier runs on this repository` });
    }
    ctx.checks = profile.commands.filter((c) => c.kind !== "install");
    if (ctx.checks.length === 0) emit({ type: "warn", message: "No build/lint/test commands discovered: the change cannot be validated automatically." });
    ctx.baseline = await ctx.check("baseline");
    // A flaky failure here would make validation blind for that check all run long: re-run failures once.
    for (const failed of ctx.baseline.results.filter((r) => !passed(r))) {
      const cmd = ctx.checks.find((c) => c.id === failed.id);
      if (!cmd) continue;
      const retry = await runCommand(cmd, { cwd: ws, timeoutMs: ctx.checkTimeoutMs, logPath: join(ctx.logs, `baseline-retry-${cmd.id.replace(/[^\w.-]+/g, "_")}.log`), knownSecrets: secrets, ...ctx.exec });
      if (passed(retry)) ctx.flakyChecks.add(cmd.id);
      emit({ type: "check", label: "baseline-retry", result: { id: retry.id, kind: retry.kind, command: retry.command, ok: passed(retry), durationMs: retry.durationMs } });
      if (passed(retry)) {
        ctx.baseline.results = ctx.baseline.results.map((r) => (r.id === cmd.id ? retry : r));
        emit({ type: "warn", message: `${cmd.id} failed once at baseline and passed on an identical re-run: the repository has a flaky test` });
      }
    }
    save("baseline.json", ctx.baseline);
    // A new project's scaffold must pass its own checks before any task work: it IS the baseline.
    let scaffoldOutcome: UnitOutcome | undefined;
    if (boot) {
      const broken = ctx.baseline.results.filter((r) => !passed(r)).map((r) => r.id);
      if (ctx.checks.length === 0) return fail("bootstrap", `The ${boot.template.id} scaffold has no checks to run; cannot validate the new project.`);
      if (broken.length) return fail("bootstrap", `The ${boot.template.id} scaffold does not pass its own checks (${broken.join(", ")}); see logs/baseline-*.log. Is the toolchain (${boot.template.stack}) installed?`);
      // Everything present now (scaffold, lockfiles from installs) is the project's starting point.
      const snap = await snapshotWorkspace(ws, runId, "U0", baseSha, ctx.identity);
      scaffoldOutcome = { unitId: "U0", title: `Scaffold ${boot.template.label}`, status: "done", attempts: 1, snapshot: snap.ref, files: await changedBetween(ws, baseSha, snap.commit), outOfScope: [] };
      emit({ type: "info", message: `scaffold passes its checks (${ctx.checks.map((c) => c.id).join(", ")}); recorded as U0 (${scaffoldOutcome.files.length} files)` });
    } else {
      await ctx.recordTooling();
    }
    // A check that fails BEFORE any change cannot tell us whether the change broke it: say so loudly.
    const baselineFailures = ctx.baseline.results.filter((r) => !passed(r)).map((r) => r.id);
    if (baselineFailures.length) {
      result.baselineFailures = baselineFailures;
      const all = baselineFailures.length === ctx.checks.length;
      emit({
        type: "warn",
        message: `${all ? "Every check" : `${baselineFailures.join(", ")}`} already fails before any change (see logs/baseline-*.log). ${all ? "The change can NOT be validated automatically" : "Regressions in these checks cannot be detected"}: fix the repository's setup or review the change carefully.`,
      });
    }
    const rk = await buildRepoKnowledge(ws, profile, join(opts.rt.config.homeDir, "cache", "symbols"));
    ctx.rk = rk;
    save("repo_knowledge.json", {
      indexed: rk.index.files.size,
      stats: rk.index.stats,
      definitions: [...rk.index.files.values()].reduce((n, f) => n + f.defs.length, 0),
      edges: [...rk.graph.out.values()].reduce((n, m) => n + m.size, 0),
      conventions: rk.conventions.facts,
    });
    emit({ type: "info", message: `indexed ${rk.index.files.size} source files (${rk.index.stats.parsed} parsed, ${rk.index.stats.cached} cached); ${rk.conventions.facts.length} conventions detected` });
    emit({ type: "stage", stage: "analyze", status: "done" });

    // ── TRIAGE ───────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "triage", status: "start" });
    const triage = await ctx.agent(triageSpec, renderTriagePrompt(opts.task, profile));
    if (!triage.ok) return fail("triage", `Triage agent produced no brief (${triage.reason}${triage.error ? `: ${triage.error}` : ""})`);
    const brief = triage.value;
    result.brief = brief;
    save("task_brief.json", brief);
    const blocking = brief.questions.filter((q) => q.blocking);
    if (blocking.length > 0) {
      emit({ type: "stage", stage: "triage", status: "done", detail: `${blocking.length} blocking question(s)` });
      return finish("needs_input", { questions: blocking });
    }
    emit({ type: "stage", stage: "triage", status: "done", detail: `${brief.taskType}, tier ${brief.tier}: ${brief.summary}` });

    // ── BRANCH ── (a bootstrapped project already has its branch, starting at the empty root commit)
    let branch: string;
    if (boot) branch = boot.branch;
    else {
      emit({ type: "stage", stage: "branch", status: "start" });
      branch = await createWorkingBranch(ws, factoryBranchName(brief.taskType, brief.summary, runId), gitState.defaultBranch);
      result.branch = branch;
      emit({ type: "stage", stage: "branch", status: "done", detail: branch });
    }

    // ── EXPLORE (only when the source does not fit the context budget) ───────
    const query = `${opts.task}\n${brief.summary}\n${brief.requirements.map((r) => r.text).join("\n")}`;
    const budget = contextBudgetChars(opts.rt.config.llm.contextWindow);
    const p1 = opts.contextStrategy === "p1";
    let exploration: ExplorationResult | undefined;
    const sourceChars = [...rk.index.files.keys()].reduce((n, p) => n + Math.max(0, fileSize(ws, p)), 0);
    const explorerMode = opts.explorer ?? "auto";
    const shouldExplore = !p1 && (explorerMode === "always" || (explorerMode === "auto" && sourceChars > budget));
    if (!p1 && explorerMode === "auto" && !shouldExplore) {
      emit({ type: "info", message: `source (${Math.round(sourceChars / 1000)}k chars) fits the context budget (${Math.round(budget / 1000)}k): skipping exploration` });
    }
    if (shouldExplore) {
      emit({ type: "stage", stage: "explore", status: "start" });
      const map = buildRepoMapText(rk, query, Math.floor(budget * 0.6));
      const explore = await ctx.agent(explorerSpec(ws), renderExplorePrompt({ task: opts.task, brief, map: map.text, conventions: renderConventions(rk.conventions) }));
      if (explore.ok) {
        exploration = explore.value;
        save("exploration.json", exploration);
        emit({ type: "stage", stage: "explore", status: "done", detail: `targets: ${exploration.targetFiles.map((t) => t.path).join(", ") || "(new files only)"}` });
      } else {
        emit({ type: "stage", stage: "explore", status: "failed", detail: `${explore.reason}${explore.error ? `: ${explore.error}` : ""}; continuing without it` });
      }
    }
    const explorerTargets = exploration?.targetFiles.map((t) => t.path) ?? [];
    const explorerRelated = exploration?.relatedFiles.map((t) => t.path) ?? [];
    const explorerNotes = exploration
      ? [
          `Files to change: ${exploration.targetFiles.map((t) => `${t.path} (${t.reason})`).join("; ") || "none"}`,
          exploration.newFiles.length ? `Files to create: ${exploration.newFiles.map((t) => `${t.path} (${t.reason})`).join("; ")}` : "",
          exploration.notes ? `Notes: ${exploration.notes}` : "",
        ].filter(Boolean).join("\n")
      : undefined;

    // Task-level context: used for planning, recorded for evaluation (context recall).
    const pack = buildContextPack(ws, rk, { query, budgetChars: budget, targets: explorerTargets, related: explorerRelated });
    const p1Context = p1 ? selectContext(ws, profile, query, budget) : undefined;
    save("context_pack.json", {
      strategy: p1 ? "p1" : "p2",
      chars: p1Context ? p1Context.chars : pack.chars,
      files: p1Context
        ? p1Context.files.map((f) => ({ path: f.path, origin: "ranked", sliced: false, chars: f.content.length }))
        : pack.files.map((f) => ({ path: f.path, origin: f.origin, sliced: f.sliced, chars: f.content.length })),
      mapFiles: p1Context ? [] : pack.mapFiles,
      seeds: p1Context ? [] : pack.seeds,
    });

    // ── TIER & PLAN ──────────────────────────────────────────────────────────
    const floor = tierFloor(brief, { files: explorerTargets.length + (exploration?.newFiles.length ?? 0), newFiles: exploration?.newFiles.length ?? 0 });
    const tier: Tier = maxTier(brief.tier, floor.tier);
    result.tier = tier;
    if (tier !== brief.tier) emit({ type: "info", message: `tier raised from ${brief.tier} to ${tier}: ${floor.reasons.join("; ")}` });

    let plan: Plan;
    let milestoneRun: MilestonesResult | undefined;
    const contextFor = (q: string) => `${ctx.lessonsFor(q)}${p1Context ? renderContext(p1Context) : renderContextPack(q === query ? pack : buildContextPack(ws, rk, { query: q, budgetChars: budget, targets: explorerTargets, related: explorerRelated }))}`;
    if (tier === "XL") {
      // ── MILESTONES (tier XL): plan approval is mandatory ──────────────────
      const gate = await milestoneGate(ctx, { brief, context: contextFor(query) });
      if (gate.kind === "failed") return fail("plan", gate.error);
      if (gate.kind === "declined") return finish("no_changes", { error: "The milestone plan was not approved; nothing was changed. Retry with guidance to get a different plan." });
      if (gate.kind === "ask") return finish("needs_input", { questions: [gate.question] });
      milestoneRun = await runMilestones(ctx, { task: opts.task, brief, milestones: gate.plan, contextFor, explorerRelated, ...(explorerNotes ? { explorerNotes } : {}), ...(scaffoldOutcome ? { start: scaffoldOutcome } : {}) });
      plan = milestoneRun.plan;
    } else if (tier === "S") {
      const guessTargets = explorerTargets.length ? explorerTargets : pack.files.filter((f) => f.origin !== "target" && !isTestFile(f.path)).slice(0, 2).map((f) => f.path);
      plan = singleUnitPlan(brief, guessTargets);
      emit({ type: "info", message: "tier S: single work unit, no planning call" });
    } else {
      emit({ type: "stage", stage: "plan", status: "start", detail: `tier ${tier}` });
      const planOut = await ctx.agent(
        plannerSpec(ws, brief, tier),
        renderPlanPrompt({ task: opts.task, brief, tier, context: contextFor(query), ...(explorerNotes ? { explorerNotes } : {}) }),
      );
      if (!planOut.ok) return fail("plan", `Planner produced no valid plan (${planOut.reason}${planOut.error ? `: ${planOut.error}` : ""})`);
      plan = planOut.value;
      emit({ type: "stage", stage: "plan", status: "done", detail: plan.units.map((u) => `${u.id} ${u.title}`).join(" | ") });
    }
    result.plan = plan;
    save("plan.json", { tier, floorReasons: floor.reasons, plan });

    // ── UNITS ────────────────────────────────────────────────────────────────
    const units = milestoneRun
      ? milestoneRun.units
      : await executeUnits(ctx, { task: opts.task, brief, plan, explorerRelated, ...(explorerNotes ? { explorerNotes } : {}), ...(scaffoldOutcome ? { start: scaffoldOutcome } : {}) });
    result.units = units.outcomes;
    if (units.verdict) result.validation = units.verdict;
    if (!units.ok) {
      if (units.error?.startsWith("Implementer failed")) return fail("implement", units.error);
      const diff = await stageAndDiff(ws);
      return finish("escalated", { error: `${units.error}. Completed units are kept as snapshots; the workspace holds the last good state.`, filesChanged: diff.files, diffStat: diff.stat });
    }
    let head = units.head;
    if (units.outcomes.every((u) => u.status === "empty")) return finish("no_changes", { error: "No unit made any change." });

    // ── REVIEW ⇄ CORRECT ── (milestones were already reviewed one by one)
    if (milestoneRun) {
      if (opts.review !== "off") {
        result.review = milestoneRun.review;
        save("review_summary.json", milestoneRun.review);
      }
    } else if (opts.review !== "off") {
      const newFiles = plan.units.flatMap((u) => u.newFiles);
      // Size review by the change actually made, not the predicted tier: one unit touching at most two
      // source files gets the single combined pass.
      const sourceFilesChanged = new Set(units.outcomes.flatMap((u) => u.files.map((f) => f.path)).filter((p) => !isTestFile(p)));
      const reviewTier: Tier = plan.units.length === 1 && sourceFilesChanged.size <= 2 ? "S" : tier;
      if (reviewTier !== tier) emit({ type: "info", message: `small change (${sourceFilesChanged.size} source file(s)): single combined review pass` });
      const rev = await reviewAndCorrect(ctx, { brief, plan, tier: reviewTier, head, newFiles });
      result.review = rev.summary;
      head = rev.head;
      if (rev.verdict) result.validation = rev.verdict;
      save("review_summary.json", rev.summary);
    }

    // ── FINAL VALIDATION (when earlier checks were scoped to touched projects) ──
    if (ctx.partialValidation) {
      emit({ type: "stage", stage: "validate", status: "start", detail: "final: all projects" });
      const { run: finalRun, verdict: finalVerdict } = await ctx.validate("final");
      save("validation_final.json", { verdict: finalVerdict, results: finalRun.results });
      result.validation = finalVerdict;
      if (!finalVerdict.ok) {
        emit({ type: "stage", stage: "validate", status: "failed", detail: `final: new failures in ${finalVerdict.newFailures.map((f) => f.id).join(", ")}` });
        const diff = await stageAndDiff(ws);
        return finish("validation_failed", {
          error: `The change breaks ${finalVerdict.newFailures.map((f) => f.id).join(", ")} in another project (found by the final full validation). Nothing committed.`,
          filesChanged: diff.files,
          diffStat: diff.stat,
        });
      }
      emit({ type: "stage", stage: "validate", status: "done", detail: "final: no new failures in any project" });
    }

    // ── HYGIENE ──────────────────────────────────────────────────────────────
    await ctx.cleanTooling();
    const diff = await stageAndDiff(ws);
    result.filesChanged = diff.files;
    result.diffStat = diff.stat;
    writeFileSync(join(runDir, "artifacts", "change.patch"), diff.patch);
    if (diff.files.length === 0) return finish("no_changes", { error: "No unit made any change." });
    const remainingBlocking = result.review?.remaining.filter((f) => f.severity === "blocking") ?? [];
    emit({ type: "stage", stage: "hygiene", status: "start" });
    const hygiene = checkDiffHygiene(diff.patch, diff.files, { knownSecrets: secrets, isTestFile });
    result.hygiene = hygiene;
    save("hygiene.json", hygiene);
    const blockingHygiene = hygiene.filter((h) => h.rule === "secret" || h.rule === "conflict_marker");
    for (const h of hygiene) emit({ type: blockingHygiene.includes(h) ? "warn" : "info", message: `hygiene: ${h.rule} in ${h.file} (${h.detail})` });
    if (blockingHygiene.length) {
      emit({ type: "stage", stage: "hygiene", status: "failed" });
      return finish("blocked_by_hygiene", { error: "Diff hygiene found a likely secret or conflict marker; nothing was committed." });
    }
    emit({ type: "stage", stage: "hygiene", status: "done" });

    // ── COMMIT PREP → AWAITING APPROVAL (→ COMMIT with autoCommit) ──────────
    emit({ type: "stage", stage: "commit", status: "start", detail: "preparing commit plan" });
    // The reviewed, validated tree is the invariant every composed commit sequence must end in.
    const final = await snapshotWorkspace(ws, runId, "final", head, ctx.identity);
    const done = units.outcomes.filter((u) => u.status === "done" && u.snapshot);
    // Blocking findings left after the last correction round: everything is prepared (reviewed tree,
    // commit plan with the findings recorded), but a human must accept before anything is committed.
    const escalationReason = remainingBlocking.length
      ? `Blocking review findings remain after ${result.review!.rounds} round(s): ${remainingBlocking.map((f) => `${f.file ?? f.requirementId ?? ""} ${f.problem}`).join("; ")}`
      : undefined;
    const state: RunState = {
      version: 1,
      runId,
      status: escalationReason ? "escalated" : "awaiting_approval",
      ...(escalationReason ? { escalation: { kind: "review" as const, reason: escalationReason } } : {}),
      source: opts.source,
      runDir,
      workspaceDir: ws,
      branch,
      baseSha,
      defaultBranch: gitState.defaultBranch,
      remote: { name: "origin", url: await remoteUrl(ws) },
      identity: ctx.identity,
      brief,
      tier,
      units: await Promise.all(done.map(async (u) => ({
        unitId: u.unitId,
        title: u.title,
        intent: plan.units.find((p) => p.id === u.unitId)?.intent ?? u.title,
        snapshot: (await revParse(ws, u.snapshot!))!,
      }))),
      finalSnapshot: final.commit,
      finalTreeSha: final.tree,
      hygieneBlocking: false,
      updatedAt: new Date().toISOString(),
    };
    saveRunState(state);
    const commitPlan = await prepareCommitPlan(state, opts.task, (spec, prompt) => ctx.agent(spec, prompt), result.review?.remaining ?? []);
    result.commitPlan = commitPlan;
    emit({ type: "stage", stage: "commit", status: "done", detail: `${commitPlan.commits.length} commit(s) planned: ${commitPlan.commits.map((c) => c.subject).join(" | ")}` });
    if (escalationReason) return finish("escalated", { error: `${escalationReason.replace(/[.\s]+$/, "")}. Nothing committed; a human can accept the change as-is (findings are recorded in the commit message), retry with guidance, or abandon.` });
    if (!opts.autoCommit) return finish("awaiting_approval");

    const approved = await approveCommits(state);
    if (gitState.defaultBranch) {
      const after = await revParse(ws, `refs/heads/${gitState.defaultBranch}`);
      if (after && after !== baseSha) return fail("commit", `Default branch ${gitState.defaultBranch} moved during the run (${after}); aborting.`);
    }
    const last = approved.shas.at(-1)!;
    const message = (await git(ws, ["log", "-1", "--format=%B", last])).stdout;
    return finish("committed", { commitSha: last, commitShas: approved.shas, commitMessage: message });
  } catch (err) {
    if (err instanceof RunCancelled || opts.signal?.aborted) return finish("cancelled", { error: "Run cancelled" });
    return fail(ctx.currentStage, err instanceof Error ? err.message : String(err));
  }
}
