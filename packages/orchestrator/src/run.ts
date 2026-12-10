/**
 * P1 run pipeline (BLUEPRINT §2, tier S path):
 *   PREPARING → ANALYZING (profile, install, baseline) → CLARIFYING (triage) → branch →
 *   IMPLEMENTING (implement + up to N fix attempts against the baseline) → hygiene → COMMITTING (local only).
 *
 * Code decides what happens next; agents only produce typed artifacts. Nothing is ever pushed.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { TaskBrief, UnitResult } from "@factory/core";
import {
  buildContextPack,
  buildRepoKnowledge,
  buildRepoMapText,
  createRunCheckTool,
  explorerSpec,
  implementerSpec,
  renderContextPack,
  renderExplorePrompt,
  renderFixPrompt,
  renderImplementPrompt,
  renderContext,
  renderTriagePrompt,
  selectContext,
  triageSpec,
  type ExplorationResult,
} from "@factory/agents";
import {
  cloneRepo,
  commitStaged,
  createWorkingBranch,
  factoryBranchName,
  inspectRepo,
  revParse,
  stageAndDiff,
  type ChangedFile,
  type CommitIdentity,
} from "@factory/git";
import { invokeWithRetry, type AgentEvent, type AgentOutcome, type FactoryPiRuntime, type RateLimitPolicy } from "@factory/pi-runtime";
import { analyzeRepo, commandFor, fileSize, isTestFile, renderConventions, type RepoProfile } from "@factory/repo-intel";
import {
  checkDiffHygiene,
  compareToBaseline,
  passed,
  runChecks,
  runCommand,
  type CheckRun,
  type CommandResult,
  type HygieneFinding,
  type ValidationVerdict,
} from "@factory/validation";

export type Stage = "prepare" | "analyze" | "triage" | "branch" | "explore" | "implement" | "validate" | "hygiene" | "commit";

export type RunEvent =
  | { type: "stage"; stage: Stage; status: "start" | "done" | "failed"; detail?: string }
  | { type: "info"; message: string }
  | { type: "warn"; message: string }
  | { type: "agent"; event: AgentEvent }
  | { type: "rate_limited"; role: string; waitMs: number; attempt: number }
  | { type: "check"; label: string; result: { kind: string; command: string; ok: boolean; durationMs: number } };

export type RunStatus = "committed" | "needs_input" | "validation_failed" | "no_changes" | "blocked_by_hygiene" | "failed";

export interface RunResult {
  runId: string;
  status: RunStatus;
  runDir: string;
  workspaceDir: string;
  defaultBranch?: string;
  baseSha?: string;
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  brief?: TaskBrief;
  unitResult?: UnitResult;
  filesChanged?: ChangedFile[];
  diffStat?: string;
  validation?: ValidationVerdict;
  hygiene?: HygieneFinding[];
  questions?: TaskBrief["questions"];
  error?: string;
  usage: { agentCalls: number; inputTokens: number; outputTokens: number };
  durationMs: number;
}

export interface RunOptions {
  /** Git URL or local path of the repository. */
  source: string;
  task: string;
  rt: FactoryPiRuntime;
  identity?: CommitIdentity;
  /** Fix attempts after the first implementation (BLUEPRINT budget: 3 attempts per unit in total). */
  maxFixAttempts?: number;
  checkTimeoutMs?: number;
  installTimeoutMs?: number;
  rateLimit?: RateLimitPolicy;
  /**
   * When to run the Explorer agent. "auto" (default): only when the indexed source is larger than the
   * context budget — if everything fits, the implementer can see it all and exploration only adds cost
   * (measured: +34% tokens, no pass-rate gain on node-shop).
   */
  explorer?: "auto" | "always" | "never";
  /** "p2" (default): map-ranked pack + Explorer. "p1": keyword selection only — kept for A/B evaluation. */
  contextStrategy?: "p1" | "p2";
  onEvent?: (e: RunEvent) => void;
  signal?: AbortSignal;
}

export const DEFAULT_IDENTITY: CommitIdentity = { name: "AI Software Factory", email: "factory@localhost" };

const COMMIT_TYPE: Record<string, string> = { bugfix: "fix", feature: "feat", refactor: "refactor", chore: "chore", docs: "docs", new_project: "feat" };

export function newRunId(now = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  return `${ts}-${randomBytes(3).toString("hex")}`;
}

export function buildCommitMessage(brief: TaskBrief, runId: string): string {
  const type = COMMIT_TYPE[brief.taskType] ?? "chore";
  let summary = brief.summary.trim().replace(/\.$/, "");
  summary = summary.charAt(0).toLowerCase() + summary.slice(1);
  const max = 72 - type.length - 2;
  const subject = `${type}: ${summary.length > max ? `${summary.slice(0, max - 1).trimEnd()}…` : summary}`;
  const reqs = brief.requirements.map((r) => `- ${r.text}`).join("\n");
  return `${subject}\n\n${reqs}\n\nFactory-Run: ${runId}\n`;
}

/** Character budget for the context pack: ~35 % of the context window at ~3.5 chars/token. */
export const contextBudgetChars = (contextWindow: number) => Math.floor(contextWindow * 0.35 * 3.5);

export async function runTask(opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const runId = newRunId();
  const runDir = join(opts.rt.config.homeDir, "runs", runId);
  const ws = join(runDir, "workspace");
  const artifacts = join(runDir, "artifacts");
  const logs = join(runDir, "logs");
  const sessions = join(runDir, "pi-sessions");
  for (const d of [artifacts, logs, sessions]) mkdirSync(d, { recursive: true });

  const usage = { agentCalls: 0, inputTokens: 0, outputTokens: 0 };
  const result: RunResult = { runId, status: "failed", runDir, workspaceDir: ws, usage, durationMs: 0 };
  const secrets = opts.rt.knownSecrets;
  const checkTimeoutMs = opts.checkTimeoutMs ?? 10 * 60_000;

  let currentStage: Stage = "prepare";
  const emit = (e: RunEvent) => {
    if (e.type === "stage" && e.status === "start") currentStage = e.stage;
    appendFileSync(join(runDir, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
    opts.onEvent?.(e);
  };
  const save = (name: string, data: unknown) => writeFileSync(join(artifacts, name), JSON.stringify(data, null, 2) + "\n");
  const finish = (status: RunStatus, extra: Partial<RunResult> = {}): RunResult => {
    Object.assign(result, extra, { status, durationMs: Date.now() - started });
    save("run_summary.json", { ...result, brief: undefined, unitResult: undefined });
    return result;
  };
  const fail = (stage: Stage, error: string) => {
    emit({ type: "stage", stage, status: "failed", detail: error });
    return finish("failed", { error });
  };
  const track = <T>(out: AgentOutcome<T>) => {
    usage.agentCalls++;
    usage.inputTokens += out.usage.inputTokens;
    usage.outputTokens += out.usage.outputTokens;
    return out;
  };
  const agentOpts = {
    onEvent: (event: AgentEvent) => emit({ type: "agent", event }),
    onRetry: (e: { role: string; waitMs: number; attempt: number }) => emit({ type: "rate_limited", role: e.role, waitMs: e.waitMs, attempt: e.attempt }),
    ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}),
  };
  const emitChecks = (label: string, run: CheckRun) => {
    for (const r of run.results) emit({ type: "check", label, result: { kind: r.kind, command: r.command, ok: passed(r), durationMs: r.durationMs } });
  };

  try {
    writeFileSync(join(runDir, "task.md"), opts.task.trim() + "\n");

    // ── PREPARING ────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "prepare", status: "start", detail: opts.source });
    await cloneRepo(opts.source, ws);
    const gitState = await inspectRepo(ws);
    save("git_state.json", gitState);
    if (gitState.empty || !gitState.headSha) return fail("prepare", "The repository is empty. New-project bootstrapping arrives in Phase 7.");
    if (gitState.hasSubmodules) emit({ type: "warn", message: "Repository has submodules; they were not cloned and will not be modified." });
    if (gitState.usesLfs) emit({ type: "warn", message: "Repository uses Git LFS; large files may be pointers only." });
    result.defaultBranch = gitState.defaultBranch ?? undefined;
    result.baseSha = gitState.headSha;
    emit({ type: "stage", stage: "prepare", status: "done", detail: `default branch ${gitState.defaultBranch} @ ${gitState.headSha.slice(0, 8)}` });

    // ── ANALYZING ────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "analyze", status: "start" });
    let profile: RepoProfile = analyzeRepo(ws);
    save("repo_profile.json", profile);
    emit({ type: "info", message: `stack: ${profile.stacks.join(", ") || "unknown"}; checks: ${profile.commands.filter((c) => c.kind !== "install").map((c) => c.kind).join(", ") || "none"}` });
    const install = commandFor(profile, "install");
    if (install) {
      emit({ type: "info", message: `installing dependencies: ${install.command}` });
      const r: CommandResult = await runCommand(install, { cwd: ws, timeoutMs: opts.installTimeoutMs ?? 15 * 60_000, logPath: join(logs, "install.log"), knownSecrets: secrets });
      emit({ type: "check", label: "install", result: { kind: "install", command: r.command, ok: passed(r), durationMs: r.durationMs } });
      if (!passed(r)) emit({ type: "warn", message: `dependency install failed (exit ${r.exitCode}); checks may fail. See logs/install.log` });
      profile = analyzeRepo(ws); // install may generate files that change discovery; keep in sync
    }
    const checks = profile.commands.filter((c) => c.kind !== "install");
    if (checks.length === 0) emit({ type: "warn", message: "No build/lint/test commands discovered: the change cannot be validated automatically." });
    const baseline = await runChecks(checks, { cwd: ws, timeoutMs: checkTimeoutMs, logDir: logs, label: "baseline", knownSecrets: secrets });
    save("baseline.json", baseline);
    emitChecks("baseline", baseline);
    const rk = await buildRepoKnowledge(ws, profile, join(opts.rt.config.homeDir, "cache", "symbols"));
    save("repo_knowledge.json", {
      indexed: rk.index.files.size,
      stats: rk.index.stats,
      definitions: [...rk.index.files.values()].reduce((n, f) => n + f.defs.length, 0),
      edges: [...rk.graph.out.values()].reduce((n, m) => n + m.size, 0),
      conventions: rk.conventions.facts,
    });
    emit({ type: "info", message: `indexed ${rk.index.files.size} source files (${rk.index.stats.parsed} parsed, ${rk.index.stats.cached} cached); ${rk.conventions.facts.length} conventions detected` });
    emit({ type: "stage", stage: "analyze", status: "done" });

    // ── CLARIFYING ───────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "triage", status: "start" });
    const triage = track(
      await invokeWithRetry(opts.rt, triageSpec, { prompt: renderTriagePrompt(opts.task, profile), workspaceDir: ws, sessionDir: sessions, ...(opts.signal ? { signal: opts.signal } : {}) }, agentOpts),
    );
    if (!triage.ok) return fail("triage", `Triage agent produced no brief (${triage.reason}${triage.error ? `: ${triage.error}` : ""})`);
    const brief = triage.value;
    result.brief = brief;
    save("task_brief.json", brief);
    const blocking = brief.questions.filter((q) => q.blocking);
    if (blocking.length > 0) {
      emit({ type: "stage", stage: "triage", status: "done", detail: `${blocking.length} blocking question(s)` });
      return finish("needs_input", { questions: blocking });
    }
    if (brief.tier !== "S") emit({ type: "warn", message: `Triage rated this tier ${brief.tier}. Phase 1 implements everything as a single unit; multi-unit planning arrives in Phase 3.` });
    emit({ type: "stage", stage: "triage", status: "done", detail: `${brief.taskType}, tier ${brief.tier}: ${brief.summary}` });

    // ── BRANCH ───────────────────────────────────────────────────────────────
    emit({ type: "stage", stage: "branch", status: "start" });
    const branch = await createWorkingBranch(ws, factoryBranchName(brief.taskType, brief.summary, runId), gitState.defaultBranch);
    result.branch = branch;
    emit({ type: "stage", stage: "branch", status: "done", detail: branch });

    // ── IMPLEMENTING (+ fix loop) ────────────────────────────────────────────
    const runCheckTool = createRunCheckTool({
      workspaceDir: ws,
      commands: checks,
      timeoutMs: checkTimeoutMs,
      knownSecrets: secrets,
      onRun: (kind, ok) => emit({ type: "info", message: `agent ran ${kind}: ${ok ? "pass" : "fail"}` }),
    });
    const query = `${opts.task}\n${brief.summary}\n${brief.requirements.map((r) => r.text).join("\n")}`;
    const budget = contextBudgetChars(opts.rt.config.llm.contextWindow);

    // ── EXPLORING (larger repos): find where the change belongs before implementing ──
    let exploration: ExplorationResult | undefined;
    const p1 = opts.contextStrategy === "p1";
    const sourceChars = [...rk.index.files.keys()].reduce((n, p) => n + Math.max(0, fileSize(ws, p)), 0);
    const explorerMode = opts.explorer ?? "auto";
    const shouldExplore = explorerMode === "always" || (explorerMode === "auto" && sourceChars > budget);
    if (!p1 && explorerMode === "auto" && !shouldExplore) {
      emit({ type: "info", message: `source (${Math.round(sourceChars / 1000)}k chars) fits the context budget (${Math.round(budget / 1000)}k): skipping exploration` });
    }
    if (!p1 && shouldExplore) {
      emit({ type: "stage", stage: "explore", status: "start" });
      const map = buildRepoMapText(rk, query, Math.floor(budget * 0.6));
      const explore = track(
        await invokeWithRetry(
          opts.rt,
          explorerSpec(ws),
          { prompt: renderExplorePrompt({ task: opts.task, brief, map: map.text, conventions: renderConventions(rk.conventions) }), workspaceDir: ws, sessionDir: sessions, ...(opts.signal ? { signal: opts.signal } : {}) },
          agentOpts,
        ),
      );
      if (explore.ok) {
        exploration = explore.value;
        save("exploration.json", exploration);
        emit({ type: "stage", stage: "explore", status: "done", detail: `targets: ${exploration.targetFiles.map((t) => t.path).join(", ") || "(new files only)"}` });
      } else {
        // Exploration is an aid, not a gate: continue with deterministic context.
        emit({ type: "stage", stage: "explore", status: "failed", detail: `${explore.reason}${explore.error ? `: ${explore.error}` : ""}; continuing without it` });
      }
    }

    const pack = buildContextPack(ws, rk, {
      query,
      budgetChars: budget,
      targets: exploration?.targetFiles.map((t) => t.path) ?? [],
      related: exploration?.relatedFiles.map((t) => t.path) ?? [],
    });
    // P1 strategy (keyword selection, no exploration) is kept for A/B evaluation only.
    const p1Context = p1 ? selectContext(ws, profile, query, budget) : undefined;
    const contextText = p1Context ? renderContext(p1Context) : renderContextPack(pack);
    const contextFiles = p1Context ? p1Context.files.map((f) => f.path) : pack.files.map((f) => f.path);
    save("context_pack.json", {
      strategy: p1 ? "p1" : "p2",
      chars: p1Context ? p1Context.chars : pack.chars,
      files: p1Context
        ? p1Context.files.map((f) => ({ path: f.path, origin: "ranked", sliced: false, chars: f.content.length }))
        : pack.files.map((f) => ({ path: f.path, origin: f.origin, sliced: f.sliced, chars: f.content.length })),
      mapFiles: p1Context ? [] : pack.mapFiles,
      seeds: p1Context ? [] : pack.seeds,
    });
    const explorerNotes = exploration
      ? [
          `Files to change: ${exploration.targetFiles.map((t) => `${t.path} (${t.reason})`).join("; ") || "none"}`,
          exploration.newFiles.length ? `Files to create: ${exploration.newFiles.map((t) => `${t.path} (${t.reason})`).join("; ")}` : "",
          exploration.notes ? `Notes: ${exploration.notes}` : "",
        ].filter(Boolean).join("\n")
      : undefined;

    const maxFix = opts.maxFixAttempts ?? 2;
    let verdict: ValidationVerdict | undefined;
    let current: CheckRun | undefined;
    let unitResult: UnitResult | undefined;

    for (let attempt = 0; attempt <= maxFix; attempt++) {
      const isFix = attempt > 0;
      emit({ type: "stage", stage: "implement", status: "start", detail: isFix ? `fix attempt ${attempt}` : "initial implementation" });
      const prompt = isFix
        ? renderFixPrompt({ brief, failures: current!.results.filter((r) => verdict!.newFailures.some((f) => f.kind === r.kind)), attempt, files: contextFiles })
        : renderImplementPrompt({ task: opts.task, brief, profile, context: contextText, checkKinds: checks.map((c) => c.kind), ...(explorerNotes ? { explorerNotes } : {}) });
      const impl = track(
        await invokeWithRetry(opts.rt, implementerSpec, { prompt, workspaceDir: ws, sessionDir: sessions, customTools: [runCheckTool], ...(opts.signal ? { signal: opts.signal } : {}) }, agentOpts),
      );
      if (impl.ok) {
        unitResult = impl.value;
        save(`unit_result_${attempt}.json`, impl.value);
        emit({ type: "stage", stage: "implement", status: "done", detail: `${impl.value.status}: ${impl.value.summary}` });
      } else {
        emit({ type: "stage", stage: "implement", status: "failed", detail: `${impl.reason}${impl.error ? `: ${impl.error}` : ""}` });
        if (impl.reason === "error" && impl.errorKind !== "rate_limit") return fail("implement", impl.error);
      }

      emit({ type: "stage", stage: "validate", status: "start" });
      current = await runChecks(checks, { cwd: ws, timeoutMs: checkTimeoutMs, logDir: logs, label: `attempt${attempt}`, knownSecrets: secrets });
      emitChecks(`attempt ${attempt}`, current);
      verdict = compareToBaseline(baseline, current);
      save(`validation_${attempt}.json`, { verdict, results: current.results });
      emit({ type: "stage", stage: "validate", status: verdict.ok ? "done" : "failed", detail: verdict.ok ? "no new failures" : `new failures: ${verdict.newFailures.map((f) => f.kind).join(", ")}` });
      if (verdict.ok) break;
    }
    result.unitResult = unitResult;
    result.validation = verdict;

    // ── HYGIENE ──────────────────────────────────────────────────────────────
    const diff = await stageAndDiff(ws);
    result.filesChanged = diff.files;
    result.diffStat = diff.stat;
    writeFileSync(join(artifacts, "change.patch"), diff.patch);
    if (diff.files.length === 0) return finish("no_changes", { error: "The implementer made no changes." });
    if (verdict && !verdict.ok) {
      return finish("validation_failed", { error: `Checks still failing after ${maxFix} fix attempt(s): ${verdict.newFailures.map((f) => f.kind).join(", ")}. Changes left uncommitted in the workspace.` });
    }
    emit({ type: "stage", stage: "hygiene", status: "start" });
    const hygiene = checkDiffHygiene(diff.patch, diff.files, { knownSecrets: secrets, isTestFile });
    result.hygiene = hygiene;
    save("hygiene.json", hygiene);
    const blockingFindings = hygiene.filter((h) => h.rule === "secret" || h.rule === "conflict_marker");
    for (const h of hygiene) emit({ type: blockingFindings.includes(h) ? "warn" : "info", message: `hygiene: ${h.rule} in ${h.file} (${h.detail})` });
    if (blockingFindings.length) {
      emit({ type: "stage", stage: "hygiene", status: "failed" });
      return finish("blocked_by_hygiene", { error: "Diff hygiene found a likely secret or conflict marker; nothing was committed." });
    }
    emit({ type: "stage", stage: "hygiene", status: "done" });

    // ── COMMITTING (local only) ──────────────────────────────────────────────
    emit({ type: "stage", stage: "commit", status: "start" });
    const message = buildCommitMessage(brief, runId);
    const commitSha = await commitStaged(ws, message, opts.identity ?? DEFAULT_IDENTITY, gitState.defaultBranch);
    // Invariant: the default branch still points where it did before the run.
    if (gitState.defaultBranch) {
      const after = await revParse(ws, `refs/heads/${gitState.defaultBranch}`);
      if (after && after !== gitState.headSha) return fail("commit", `Default branch ${gitState.defaultBranch} moved during the run (${after}); aborting.`);
    }
    emit({ type: "stage", stage: "commit", status: "done", detail: `${commitSha.slice(0, 8)} on ${branch}` });
    return finish("committed", { commitSha, commitMessage: message });
  } catch (err) {
    return fail(currentStage, err instanceof Error ? err.message : String(err));
  }
}
