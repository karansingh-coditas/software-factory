/** Shared, per-run state and helpers passed to every stage. */
import type { ProjectEnv } from "./envs.ts";
import { appendFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoKnowledge } from "@factory/agents";
import type { CommitIdentity } from "@factory/git";
import {
  invokeWithRetry,
  type AgentEvent,
  type AgentOutcome,
  type AgentSpec,
  type CustomTool,
  type FactoryPiRuntime,
} from "@factory/pi-runtime";
import type { DiscoveredCommand, RepoProfile } from "@factory/repo-intel";
import { git } from "@factory/git";
import { compareToBaseline, passed, runChecks, runCommand, type CheckRun, type CommandResult, type Sandbox, type ValidationVerdict } from "@factory/validation";
import type { Static, TSchema } from "typebox";
import type { RunEvent, RunOptions, RunUsage, Stage } from "./types.ts";
import { renderLessons, type LessonStore } from "./lessons.ts";
import { WorkspaceRestoreError, withBaseTree, type Baseline } from "./baseline.ts";
import { ChangeInbox, INTERRUPTED_NOTE, isSteerable, renderChanges, steerMessage, type ChangeRequest } from "./changes.ts";
import type { TaskBrief } from "@factory/core";
import type { ResolvedMcpServer } from "@factory/config";
import { ASKING_RULES, createAskUserTool, DEFAULT_QUESTION_LIMITS, mayAsk, QuestionBoard } from "./questions.ts";

export interface RunContext {
  opts: RunOptions;
  rt: FactoryPiRuntime;
  runId: string;
  runDir: string;
  ws: string;
  logs: string;
  sessions: string;
  identity: CommitIdentity;
  checkTimeoutMs: number;
  /** Where repository scripts run (set in PREPARE) and the host-side tool dir mounted for them. */
  exec: { sandbox?: Sandbox; toolDir: string; signal?: AbortSignal };
  /** Persistent per-project tool environment (locked by this run); released when the run ends. */
  projectEnv?: ProjectEnv;
  usage: RunUsage;
  currentStage: Stage;
  emit(e: RunEvent): void;
  save(name: string, data: unknown): void;
  /** Review-correction rounds kept so far (numbers correction units R1, R2, ... across the run). */
  correctionRounds: number;
  /** Units of work snapshotted so far: each becomes one commit (status reports count them). */
  unitsCommitted: number;
  /** Live position in the work, for status reports. */
  progress: { done: number; total: number; current?: { id: string; title: string } };
  /** Observe every event the run emits (status reports). Returns an unsubscribe function. */
  onEvent(l: (e: RunEvent) => void): () => void;
  /** Non-blocking questions agents ask (always present). */
  questions: QuestionBoard;
  /** Mid-run change requests (always present; stays empty unless the caller passed an inbox). */
  changes: ChangeInbox;
  /** The current task brief (set by triage; replaced when a mid-run change is folded in). */
  brief?: TaskBrief;
  /**
   * Invoke an agent with rate-limit retry, event forwarding and usage accounting. Every change request
   * so far is appended to the prompt; for roles that shape the work, new ones are steered into the live
   * session, or (interrupt mode) the call is aborted and restarted with them.
   */
  agent<S extends TSchema>(spec: AgentSpec<S>, prompt: string, customTools?: readonly CustomTool[]): Promise<AgentOutcome<Static<S>>>;
  /**
   * Run checks and emit their results. With `scope: "changed"`, only checks of projects the working
   * tree changes touch (plus root-level checks) run; a final full run catches cross-project breakage.
   * Files the checks write are detected as tooling output (see withToolingDetection) unless
   * `detectTooling: false` (the scaffold's own checks, whose output belongs to the new project).
   */
  check(label: string, opts?: { scope?: "all" | "changed"; detectTooling?: boolean }): Promise<CheckRun>;
  /**
   * check() + baseline comparison. A failing check is re-run once: if it then passes, it is treated as
   * flaky (warned about, not blamed on the change). A check that still fails is then run on the base
   * commit (once per run, see baseline.ts): only a check that passed there counts against the change.
   */
  validate(label: string, opts?: { scope?: "all" | "changed" }): Promise<{ run: CheckRun; verdict: ValidationVerdict; flaky: string[] }>;
  /** True once any scoped check run skipped a project (a full final validation is then required). */
  partialValidation: boolean;
  /** True once a validation ran every check (so every baseline failure that still exists was seen). */
  fullValidationRan: boolean;
  /** Checks that failed and then passed on an identical re-run during this run. */
  flakyChecks: Set<string>;
  /** Tool calls the guard refused during this run. */
  guardBlocks: number;
  /** Lessons from earlier runs on this repository (absent when learning is off). */
  lessons?: LessonStore;
  /** Ids of lessons shown to agents during this run. */
  lessonsUsed: Set<string>;
  /** Prompt section with the lessons relevant to `query` ("" when none); records them as used. */
  lessonsFor(query: string): string;
  /** Files installs/checks write on their own (e.g. a tracked *.egg-info, a stamped file): not part of the change. */
  toolingPaths: string[];
  /**
   * Per tooling path, every content (blob hash, or "deleted") the tooling itself produced. A tooling path
   * is reverted only while it holds one of these, so an agent's deliberate edit to it is kept.
   */
  toolingHashes: Map<string, Set<string>>;
  /** Record files the tooling changed during installs. Call before any agent runs. */
  recordTooling(): Promise<void>;
  /** Revert tooling-generated files so they never enter a snapshot, diff or commit (files the agent changed since are kept). */
  cleanTooling(): Promise<void>;
  /**
   * Run `fn` (a check) and record every file it wrote that was clean before (unchanged from HEAD, or
   * absent) as tooling output, then clean it. Agents never edit files while a check runs, so such a
   * change was written by the check. A file the change already touched that the check rewrites (e.g. a
   * formatter) is not tooling: it is kept as rewritten, with a warning.
   */
  withToolingDetection<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Set when a baseline check could not restore the change (see withBaseTree): the workspace no longer
   * holds the change, so the run must end. Checked after every agent call and before every validation.
   */
  workspaceBroken?: Error;
  // Filled in as the run progresses.
  profile?: RepoProfile;
  checks?: DiscoveredCommand[];
  baseline?: Baseline;
  rk?: RepoKnowledge;
  baseSha?: string;
}

/** Paths that differ from HEAD in the working tree (tracked changes and new files). */
async function changedPaths(ws: string): Promise<string[]> {
  const out = (await git(ws, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout;
  return out.split("\0").filter(Boolean).map((e) => e.slice(3).replace(/\\/g, "/"));
}

/**
 * `{path → blob hash}` for files in the working tree, fed to git on stdin (no command-line length limit).
 * Never throws: a file that cannot be hashed (vanished or locked since it was listed) maps to "deleted".
 */
export async function hashFiles(ws: string, files: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!files.length) return out;
  const hashOf = async (paths: string[]) => {
    try {
      const r = await git(ws, ["hash-object", "--stdin-paths"], { allowFailure: true, input: paths.join("\n") + "\n" });
      const lines = r.stdout.trim().split(/\r?\n/).filter(Boolean);
      return r.code === 0 && lines.length === paths.length ? lines : undefined;
    } catch {
      return undefined;
    }
  };
  const all = await hashOf(files);
  if (all) {
    files.forEach((p, i) => out.set(p, all[i]!));
    return out;
  }
  // Some file could not be read: hash one at a time so only that file is affected.
  for (const p of files) out.set(p, (await hashOf([p]))?.[0] ?? "deleted");
  return out;
}

/** `{path → blob hash | "deleted"}` for every path that differs from HEAD (see changedPaths). */
async function snapshotChanged(ws: string): Promise<Map<string, string>> {
  const snap = new Map<string, string>();
  const files: string[] = [];
  for (const p of await changedPaths(ws)) {
    let isFile = false;
    try {
      isFile = statSync(join(ws, p)).isFile();
    } catch {
      // Gone from the working tree.
    }
    if (isFile) files.push(p);
    else snap.set(p, "deleted");
  }
  for (const [p, h] of await hashFiles(ws, files)) snap.set(p, h);
  return snap;
}

/**
 * Run one check on the base commit (the change set aside, see withBaseTree), with the same flaky rule
 * as validation: a failure is re-run once, and only a repeated failure counts as pre-existing.
 */
export function runOnBase(ctx: RunContext, cmd: DiscoveredCommand): Promise<CommandResult> {
  const safe = cmd.id.replace(/[^\w.-]+/g, "_");
  const once = async (label: string) => {
    const r = await runCommand(cmd, { cwd: ctx.ws, timeoutMs: ctx.checkTimeoutMs, logPath: join(ctx.logs, `${label}-${safe}.log`), knownSecrets: ctx.opts.rt.knownSecrets, ...ctx.exec });
    throwIfCancelled(ctx.opts.signal);
    ctx.emit({ type: "check", label, result: { id: r.id, kind: r.kind, command: r.command, ok: passed(r), durationMs: r.durationMs, ...(r.tests ? { tests: r.tests } : {}) } });
    return r;
  };
  if (ctx.workspaceBroken) return Promise.reject(ctx.workspaceBroken);
  return withBaseTree(ctx.ws, async () => {
    const first = await once("baseline");
    if (passed(first)) return first;
    const retry = await once("baseline-retry");
    if (passed(retry)) {
      ctx.flakyChecks.add(cmd.id);
      ctx.emit({ type: "warn", message: `${cmd.id} failed once on the original code and passed on an identical re-run: the repository has a flaky test` });
      return retry;
    }
    ctx.emit({ type: "warn", message: `${cmd.id} already fails on the original code (see logs/baseline-${safe}.log): regressions in it cannot be detected` });
    return first;
  }).catch((e: unknown) => {
    // The change is gone from the workspace: every later step must stop (see assertWorkspaceIntact).
    if (e instanceof WorkspaceRestoreError) ctx.workspaceBroken ??= e;
    throw e;
  });
}

/** Throws the restore failure recorded by runOnBase, if any: the run cannot continue without its change. */
export function assertWorkspaceIntact(ctx: Pick<RunContext, "workspaceBroken">): void {
  if (ctx.workspaceBroken) throw ctx.workspaceBroken;
}

export class RunCancelled extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "RunCancelled";
  }
}

/** Commands are killed when the run is cancelled; stop right after instead of reading the result as a failure. */
export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RunCancelled();
}

export function createRunContext(args: { opts: RunOptions; runId: string; runDir: string; identity: CommitIdentity }): RunContext {
  const { opts, runId, runDir } = args;
  const ws = join(runDir, "workspace");
  const artifacts = join(runDir, "artifacts");
  const logs = join(runDir, "logs");
  const sessions = join(runDir, "pi-sessions");

  const reportTooling = (paths: string[]) => {
    if (!paths.length) return;
    ctx.emit({ type: "info", message: `installs/checks modify ${paths.length} file(s) on their own (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""}); they are kept out of the change` });
  };
  /** Record that the tooling produced this content at this path (see toolingHashes). */
  const toolingMade = (path: string, hash: string) => {
    const seen = ctx.toolingHashes.get(path) ?? new Set<string>();
    seen.add(hash);
    ctx.toolingHashes.set(path, seen);
  };
  /** Tooling paths already reported as kept because the agent changed them (warn once each). */
  const keptTooling = new Set<string>();

  const changes = opts.changes ?? new ChangeInbox();
  const observers = new Set<(e: RunEvent) => void>();
  let mcpErrorsReported = false;
  const mcpFor = (role: string): ResolvedMcpServer[] => {
    const registry = opts.rt.mcp;
    if (!registry) return [];
    const { errors } = registry.all();
    if (errors.length && !mcpErrorsReported) {
      mcpErrorsReported = true;
      for (const e of errors) ctx.emit({ type: "warn", message: `MCP: ${e} (that server is skipped)` });
    }
    return registry.forRole(role);
  };
  const account = (role: string, out: AgentOutcome<unknown>) => {
    ctx.usage.agentCalls++;
    ctx.usage.inputTokens += out.usage.inputTokens;
    ctx.usage.outputTokens += out.usage.outputTokens;
    ctx.usage.costUsd = (ctx.usage.costUsd ?? 0) + (out.usage.costUsd ?? 0);
    const llm = opts.rt.config.llm;
    const r = (ctx.usage.byRole![role] ??= {
      model: llm.roleModelIds[role.toLowerCase()] ?? llm.modelId,
      calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, invalidSubmissions: 0, reasks: 0, durationMs: 0,
    });
    r.calls++;
    if (!out.ok) r.failed++;
    r.inputTokens += out.usage.inputTokens;
    r.outputTokens += out.usage.outputTokens;
    r.invalidSubmissions += out.usage.invalidSubmissions;
    r.reasks += out.usage.reasks;
    r.durationMs += out.usage.durationMs;
  };

  const ctx: RunContext = {
    opts,
    rt: opts.rt,
    runId,
    runDir,
    ws,
    logs,
    sessions,
    identity: args.identity,
    checkTimeoutMs: opts.checkTimeoutMs ?? 10 * 60_000,
    exec: { toolDir: join(runDir, "tools"), ...(opts.signal ? { signal: opts.signal } : {}) },
    usage: { agentCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byRole: {} },
    currentStage: "prepare",
    changes,
    questions: opts.questions ?? new QuestionBoard(changes, opts.rt.config.questions ?? DEFAULT_QUESTION_LIMITS),
    correctionRounds: 0,
    unitsCommitted: 0,
    progress: { done: 0, total: 0 },
    onEvent(l) {
      observers.add(l);
      return () => observers.delete(l);
    },
    emit(e) {
      // Cancellation is honoured at every stage boundary (agents also receive the abort signal).
      if (e.type === "stage" && e.status === "start" && opts.signal?.aborted) throw new RunCancelled();
      if (e.type === "stage" && e.status === "start") ctx.currentStage = e.stage;
      appendFileSync(join(runDir, "events.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
      for (const l of [...observers]) {
        try {
          l(e);
        } catch { /* an observer never breaks the run */ }
      }
      opts.onEvent?.(e);
    },
    save(name, data) {
      writeFileSync(join(artifacts, name), JSON.stringify(data, null, 2) + "\n");
    },
    async agent(spec, prompt, customTools) {
      const role = spec.role.toLowerCase();
      const steerable = isSteerable(role);
      // Lessons describe the repository, not this run's requests: the curator never sees changes.
      const withChanges = role !== "curator";
      // MCP servers the user connected for this role (the curator never gets any).
      const mcp = role === "curator" ? [] : mcpFor(role);
      // Roles that decide what gets built may ask the user (non-blocking) while the run takes changes.
      const asking = mayAsk(role) && !ctx.questions.isClosed && ctx.questions.limits.perRun > 0 && ctx.questions.limits.perStep > 0;
      for (let restart = 0; ; restart++) {
        const shown = withChanges ? [...ctx.changes.all()] : [];
        const arrived: ChangeRequest[] = []; // changes that come in during this call
        const callAbort = new AbortController();
        const onRunAbort = () => callAbort.abort();
        if (opts.signal?.aborted) callAbort.abort();
        opts.signal?.addEventListener("abort", onRunAbort, { once: true });
        let interrupted = false;
        const stopWatching = steerable
          ? ctx.changes.onSubmit((c) => {
              if (c.mode !== "interrupt" || interrupted) return;
              interrupted = true;
              ctx.emit({ type: "change", change: c, action: "interrupting", detail: `stopping the ${spec.role} to restart it with the change` });
              callAbort.abort();
            })
          : () => {};
        const steering = steerable
          ? {
              attach(deliver: (text: string) => void) {
                // A retried invocation (after a rate limit) also gets the changes from earlier attempts.
                for (const c of arrived) deliver(steerMessage(c));
                return ctx.changes.onSubmit((c) => {
                  if (c.mode === "interrupt") return;
                  arrived.push(c);
                  deliver(steerMessage(c));
                  ctx.emit({ type: "change", change: c, action: "steering", detail: `sent to the running ${spec.role}; it sees it after its current step` });
                });
              },
            }
          : undefined;
        let out: AgentOutcome<Static<typeof spec.outputSchema>>;
        try {
          out = await invokeWithRetry(
            opts.rt,
            spec,
            {
              prompt: `${restart ? INTERRUPTED_NOTE : ""}${prompt}${renderChanges(shown)}${renderMcpServers(mcp)}${asking ? ASKING_RULES : ""}`,
              workspaceDir: ws,
              ...(mcp.length ? { mcp } : {}),
              sessionDir: sessions,
              ...(customTools || asking ? { customTools: [...(customTools ?? []), ...(asking ? [createAskUserTool(ctx.questions, role)] : [])] } : {}),
              signal: callAbort.signal,
              ...(steering ? { steering } : {}),
            },
            {
              onEvent: (event: AgentEvent) => {
                if (event.type === "guard" && event.event.kind === "blocked") ctx.guardBlocks++;
                ctx.emit({ type: "agent", event });
              },
              onRetry: (e) => ctx.emit({ type: "rate_limited", role: e.role, waitMs: e.waitMs, attempt: e.attempt }),
              ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}),
            },
          );
        } finally {
          stopWatching();
          opts.signal?.removeEventListener("abort", onRunAbort);
        }
        account(spec.role, out);
        // A change counts as seen by a role only when the result that role produced accounts for it.
        if (shown.length && out.ok) ctx.changes.markSeen(shown.map((c) => c.id), role);
        const steered = new Set(out.ok ? out.steered ?? [] : []);
        const answered = arrived.filter((c) => steered.has(steerMessage(c)));
        if (answered.length) {
          ctx.changes.markSeen(answered.map((c) => c.id), role);
          for (const c of answered) ctx.emit({ type: "change", change: c, action: "delivered", detail: `the ${spec.role} took it into account` });
        }
        // Interrupt (the user's Esc): restart this step with every change in its prompt. Edits made so far
        // stay in the workspace; the restarted agent is told to check them.
        if (interrupted && !opts.signal?.aborted && !out.ok && out.reason === "aborted" && restart < 5) {
          ctx.emit({ type: "info", message: `${spec.role} interrupted by a change request; restarting it with the change` });
          continue;
        }
        return out;
      }
    },
    partialValidation: false,
    fullValidationRan: false,
    flakyChecks: new Set(),
    guardBlocks: 0,
    lessonsUsed: new Set(),
    lessonsFor(query) {
      if (!ctx.lessons) return "";
      const selected = ctx.lessons.select(query);
      for (const l of selected) ctx.lessonsUsed.add(l.id);
      return renderLessons(selected);
    },
    async check(label, checkOpts) {
      let selected = ctx.checks ?? [];
      if (checkOpts?.scope === "changed" && selected.some((c) => c.cwd)) {
        const changed = await changedPaths(ws);
        const scoped = selected.filter((c) => !c.cwd || changed.some((f) => f.startsWith(`${c.cwd}/`)));
        if (scoped.length < selected.length) {
          ctx.partialValidation = true;
          const skipped = selected.filter((c) => !scoped.includes(c)).map((c) => c.id);
          ctx.emit({ type: "info", message: `checking only the projects this change touches; skipped ${skipped.join(", ")} (validated in the final full run)` });
        }
        selected = scoped;
      }
      const runAll = () => runChecks(selected, { cwd: ws, timeoutMs: ctx.checkTimeoutMs, logDir: logs, label, knownSecrets: opts.rt.knownSecrets, ...ctx.exec });
      const run = await (checkOpts?.detectTooling === false ? runAll() : ctx.withToolingDetection(runAll));
      throwIfCancelled(opts.signal);
      for (const r of run.results) ctx.emit({ type: "check", label, result: { id: r.id, kind: r.kind, command: r.command, ok: passed(r), durationMs: r.durationMs, ...(r.tests ? { tests: r.tests } : {}) } });
      return run;
    },
    async validate(label, checkOpts) {
      const baseline = ctx.baseline;
      if (!baseline) throw new Error("validate() before baseline");
      assertWorkspaceIntact(ctx);
      const checks = ctx.checks ?? [];
      const run = await ctx.check(label, checkOpts);
      if (run.results.length >= checks.length) ctx.fullValidationRan = true;
      const flaky: string[] = [];
      const known = (id: string) => baseline.known().results.find((r) => r.id === id);
      for (const failed of run.results.filter((r) => !passed(r))) {
        const cmd = checks.find((c) => c.id === failed.id);
        if (!cmd) continue;
        // Already known to fail on the original code: a re-run cannot change the verdict.
        const before = known(cmd.id);
        if (before && !passed(before)) continue;
        const retryLabel = `${label}-retry`;
        const logPath = join(logs, `${retryLabel}-${cmd.id.replace(/[^\w.-]+/g, "_")}.log`);
        const retry = await ctx.withToolingDetection(() => runCommand(cmd, { cwd: ws, timeoutMs: ctx.checkTimeoutMs, logPath, knownSecrets: opts.rt.knownSecrets, ...ctx.exec }));
        throwIfCancelled(opts.signal);
        ctx.emit({ type: "check", label: retryLabel, result: { id: retry.id, kind: retry.kind, command: retry.command, ok: passed(retry), durationMs: retry.durationMs, ...(retry.tests ? { tests: retry.tests } : {}) } });
        if (passed(retry)) {
          flaky.push(cmd.id);
          ctx.flakyChecks.add(cmd.id);
          run.results = run.results.map((r) => (r.id === cmd.id ? retry : r));
          ctx.emit({ type: "warn", message: `${cmd.id} failed once and passed on an identical re-run: probably a flaky test, not caused by the change (first run: logs/${label}-${cmd.id.replace(/[^\w.-]+/g, "_")}.log)` });
        }
      }
      // Still failing: did it already fail before the change? (runs on the base commit at most once per run)
      for (const failed of run.results.filter((r) => !passed(r))) {
        const cmd = checks.find((c) => c.id === failed.id);
        if (cmd) await baseline.resultFor(cmd);
      }
      assertWorkspaceIntact(ctx);
      return { run, verdict: compareToBaseline(baseline.known(), run), flaky };
    },
    toolingPaths: [],
    toolingHashes: new Map(),
    async recordTooling() {
      const snap = await snapshotChanged(ws);
      ctx.toolingPaths = [...snap.keys()];
      for (const [p, h] of snap) toolingMade(p, h);
      reportTooling(ctx.toolingPaths);
      await ctx.cleanTooling();
    },
    async withToolingDetection(fn) {
      const before = await snapshotChanged(ws);
      const result = await fn();
      const after = await snapshotChanged(ws);
      const known = new Set(ctx.toolingPaths);
      // A known tooling file the check wrote again: that content is tooling output too, unless it held
      // the agent's own edit before the check (then it is the agent's file, rewritten like a formatter would).
      for (const p of known) {
        const b = before.get(p);
        const a = after.get(p);
        if (a !== undefined && a !== b && (b === undefined || ctx.toolingHashes.get(p)?.has(b))) toolingMade(p, a);
      }
      const written = [...new Set([...before.keys(), ...after.keys()])].filter((p) => !known.has(p) && before.get(p) !== after.get(p));
      // Dirty before the check and not tooling: the change's own file. A check rewriting it (a formatter)
      // is kept; reverting it to HEAD would throw the change away.
      const rewritten = written.filter((p) => before.has(p));
      if (rewritten.length) {
        ctx.emit({ type: "warn", message: `${rewritten.length} file(s) the change touches were rewritten by a check and kept as rewritten (${rewritten.slice(0, 3).join(", ")}${rewritten.length > 3 ? ", …" : ""})` });
      }
      const added = written.filter((p) => !before.has(p));
      if (added.length) {
        for (const p of added) toolingMade(p, after.get(p) ?? "deleted");
        ctx.toolingPaths.push(...added);
        reportTooling(added);
        await ctx.cleanTooling();
      }
      return result;
    },
    async cleanTooling() {
      if (!ctx.toolingPaths.length) return;
      const current = await snapshotChanged(ws);
      const revert: string[] = [];
      for (const p of ctx.toolingPaths) {
        const h = current.get(p);
        if (h === undefined) continue; // already clean
        if (ctx.toolingHashes.get(p)?.has(h) ?? true) revert.push(p);
        else if (!keptTooling.has(p)) {
          // Changed to something the tooling never produced: an agent's deliberate edit (e.g. a dependency
          // bump in a lockfile). Keep it; reverting would silently drop part of the change.
          keptTooling.add(p);
          ctx.emit({ type: "warn", message: `${p} is also written by installs/checks, but the agent changed it: keeping the agent's version` });
        }
      }
      if (!revert.length) return;
      const tracked = new Set((await git(ws, ["ls-files", "-z", "--", ...revert])).stdout.split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/")));
      const trackedPaths = revert.filter((p) => tracked.has(p));
      if (trackedPaths.length) await git(ws, ["checkout", "-q", "HEAD", "--", ...trackedPaths]);
      for (const p of revert.filter((x) => !tracked.has(x))) rmSync(join(ws, p), { force: true, recursive: true });
    },
  };
  return ctx;
}

/** Tells an agent which external (MCP) tools it has, and when to use them. Empty when none. */
export function renderMcpServers(servers: readonly ResolvedMcpServer[]): string {
  if (!servers.length) return "";
  const lines = servers.map((s) => {
    const about = typeof s.config.description === "string" && s.config.description.trim() ? `: ${s.config.description.trim()}` : "";
    return `- ${s.name} (tools named mcp__${s.name.replace(/[^A-Za-z0-9_]/g, "_")}__…)${about}`;
  });
  return `

## External tools (MCP servers connected by the user)
${lines.join("\n")}
Use them when the repository alone does not answer a question, e.g. to look up the documentation of a library or API you are not sure about. Prefer them over guessing.`;
}
