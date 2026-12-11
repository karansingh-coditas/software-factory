/**
 * Run manager: executes runs in-process, fans their events out to live subscribers, and enforces a
 * concurrency cap. Finished runs are read back from disk (views.ts); only active runs live here.
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ChangeInbox, ChangeRejected, newRunId, runTask, type ChangeMode, type ChangeRequest, type RunEvent, type RunOptions, type RunResult, type Stage } from "@factory/orchestrator";
import type { FactoryPiRuntime } from "@factory/pi-runtime";

/** Everything the UI streams: orchestrator events plus the server's own end-of-run marker. */
export type StreamEvent = (RunEvent | { type: "run_end"; status: string; error?: string }) & { at: string };

interface ActiveRun {
  controller: AbortController;
  changes: ChangeInbox;
  events: StreamEvent[];
  listeners: Set<(e: StreamEvent) => void>;
  stage: Stage | undefined;
  done: Promise<RunResult>;
}

export interface StartRun {
  source: string;
  /** Branch to start from; default: the repository's default branch. */
  baseBranch?: string;
  task: string;
  parentRunId?: string;
  /** User vouches for the repository (needed for remote sources when no container engine exists). */
  trusted?: boolean;
  actor?: string;
}

export class RunManager {
  private active = new Map<string, ActiveRun>();
  /** Results of runs finished in this process, so wait() works after completion too. */
  private finished = new Map<string, RunResult>();

  constructor(
    private readonly rt: FactoryPiRuntime,
    private readonly opts: { maxConcurrent?: number; runDefaults?: Partial<RunOptions> } = {},
  ) {}

  get config() {
    return this.rt.config;
  }

  get homeDir(): string {
    return this.rt.config.homeDir;
  }

  get model(): { provider: string; modelId: string } {
    return { provider: this.rt.config.llm.provider, modelId: this.rt.config.llm.modelId };
  }

  get maxConcurrent(): number {
    return this.opts.maxConcurrent ?? 2;
  }

  isActive(runId: string): boolean {
    return this.active.has(runId);
  }

  stageOf(runId: string): Stage | undefined {
    return this.active.get(runId)?.stage;
  }

  activeIds(): string[] {
    return [...this.active.keys()];
  }

  start(req: StartRun): string {
    const max = this.opts.maxConcurrent ?? 2;
    if (this.active.size >= max) throw new HttpError(429, `At most ${max} runs can execute at once; wait for one to finish.`);
    const runId = newRunId();
    const controller = new AbortController();
    const run: ActiveRun = { controller, changes: new ChangeInbox(), events: [], listeners: new Set(), stage: undefined, done: Promise.resolve(undefined as never) };
    this.active.set(runId, run);
    const runDir = join(this.homeDir, "runs", runId);

    const publish = (e: StreamEvent) => {
      run.events.push(e);
      for (const l of run.listeners) l(e);
    };
    run.done = runTask({
      ...this.opts.runDefaults,
      source: req.source,
      ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
      task: req.task,
      rt: this.rt,
      runId,
      ...(req.parentRunId ? { parentRunId: req.parentRunId } : {}),
      ...(req.trusted ? { trusted: true } : {}),
      ...(req.actor ? { actor: req.actor } : {}),
      signal: controller.signal,
      changes: run.changes,
      onEvent: (e) => {
        if (e.type === "stage" && e.status === "start") run.stage = e.stage;
        publish({ ...e, at: new Date().toISOString() });
      },
    })
      .catch((err): RunResult => ({
        runId,
        status: "failed",
        runDir,
        workspaceDir: join(runDir, "workspace"),
        error: err instanceof Error ? err.message : String(err),
        usage: { agentCalls: 0, inputTokens: 0, outputTokens: 0 },
        durationMs: 0,
      }))
      .then((result) => {
        const end: StreamEvent = { type: "run_end", status: result.status, ...(result.error ? { error: result.error } : {}), at: new Date().toISOString() };
        if (!existsSync(runDir)) mkdirSync(runDir, { recursive: true });
        appendFileSync(join(runDir, "events.jsonl"), JSON.stringify(end) + "\n");
        publish(end);
        this.finished.set(runId, result);
        this.active.delete(runId);
        return result;
      });
    return runId;
  }

  /** Events so far plus live ones; returns an unsubscribe function, or undefined if the run is not active. */
  subscribe(runId: string, onEvent: (e: StreamEvent) => void): { replay: StreamEvent[]; unsubscribe: () => void } | undefined {
    const run = this.active.get(runId);
    if (!run) return undefined;
    run.listeners.add(onEvent);
    return { replay: [...run.events], unsubscribe: () => run.listeners.delete(onEvent) };
  }

  /**
   * Send a change request to a running run (like typing to a coding agent while it works). "steer" goes to
   * the running agent after its current step; "interrupt" stops that agent and restarts it with the change.
   */
  requestChange(runId: string, text: string, opts: { mode?: ChangeMode; actor?: string } = {}): ChangeRequest {
    const run = this.active.get(runId);
    if (!run) throw new HttpError(409, "The run is not running; send this as guidance for a follow-up run instead");
    try {
      return run.changes.submit(text, opts);
    } catch (e) {
      if (e instanceof ChangeRejected) throw new HttpError(409, e.message);
      throw e;
    }
  }

  /** Change requests of an active run (undefined when not active). */
  changesOf(runId: string): { changes: readonly ChangeRequest[]; open: boolean } | undefined {
    const run = this.active.get(runId);
    return run ? { changes: run.changes.all(), open: !run.changes.closed } : undefined;
  }

  cancel(runId: string): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  /** Resolves when the run finishes (tests, graceful shutdown). */
  async wait(runId: string): Promise<RunResult | undefined> {
    return this.active.get(runId)?.done ?? this.finished.get(runId);
  }
}

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}
