/**
 * Mid-run change requests: the factory's equivalent of typing while an agent works (steer) or pressing
 * Esc and redirecting it (interrupt).
 *
 * A change reaches the run in three layers, so nothing depends on timing:
 *  1. Live: delivered into the running agent session (Pi steering) after its current tool call, or, for
 *     an interrupt, the agent call is aborted and restarted with the change.
 *  2. Prompts: every later agent prompt lists all changes so far, so no later step can miss one.
 *  3. Checkpoints: before each work unit, before review and before commit prep, a change the brief or
 *     plan has not absorbed yet makes the factory re-triage (requirements) and re-plan the remaining
 *     work, which may add, drop or rework units, including undoing finished work.
 *
 * Once the commit plan is being prepared the inbox is closed: later changes go to a follow-up run.
 */
export type ChangeMode = "steer" | "interrupt";

export interface ChangeRequest {
  /** C1, C2, ... in arrival order. */
  id: string;
  text: string;
  mode: ChangeMode;
  at: string;
  actor?: string;
  /** Agent roles that have seen this change (in their prompt, or delivered live before they finished). */
  seenBy: string[];
  /** Set once the brief and the remaining plan account for it. */
  appliedAt?: string;
}

export type ChangeStatus = "queued" | "delivered" | "applied";

export function changeStatus(c: Pick<ChangeRequest, "seenBy" | "appliedAt">): ChangeStatus {
  return c.appliedAt ? "applied" : c.seenBy.length ? "delivered" : "queued";
}

export class ChangeRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeRejected";
  }
}

export const MAX_CHANGE_CHARS = 4000;
export const MAX_CHANGES_PER_RUN = 20;

/** Roles whose live session takes a change: the ones that shape or write the work. */
const STEERABLE = new Set(["triage", "architect", "explorer", "planner", "replanner", "implementer"]);
export const isSteerable = (role: string) => STEERABLE.has(role.toLowerCase());

type Listener = (c: ChangeRequest) => void;

export class ChangeInbox {
  private items: ChangeRequest[] = [];
  private listeners = new Set<Listener>();
  private updateListeners = new Set<Listener>();
  private closedReason: string | undefined;

  /** Queue a change. Throws ChangeRejected when the run can no longer take one. */
  submit(text: string, opts: { mode?: ChangeMode; actor?: string } = {}): ChangeRequest {
    const t = text.trim();
    if (!t) throw new ChangeRejected("The change request is empty");
    if (t.length > MAX_CHANGE_CHARS) throw new ChangeRejected(`Keep a change request under ${MAX_CHANGE_CHARS} characters`);
    if (this.closedReason) throw new ChangeRejected(this.closedReason);
    if (this.items.length >= MAX_CHANGES_PER_RUN) throw new ChangeRejected(`At most ${MAX_CHANGES_PER_RUN} change requests per run; start a follow-up run instead`);
    const c: ChangeRequest = { id: `C${this.items.length + 1}`, text: t, mode: opts.mode ?? "steer", at: new Date().toISOString(), ...(opts.actor ? { actor: opts.actor } : {}), seenBy: [] };
    this.items.push(c);
    for (const l of [...this.listeners]) l(c);
    return c;
  }

  all(): readonly ChangeRequest[] {
    return this.items;
  }

  get(id: string): ChangeRequest | undefined {
    return this.items.find((c) => c.id === id);
  }

  /** Called for every new change (live delivery). Returns an unsubscribe function. */
  onSubmit(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Called when a change's state moves (seen, applied). */
  onUpdate(l: Listener): () => void {
    this.updateListeners.add(l);
    return () => this.updateListeners.delete(l);
  }

  markSeen(ids: Iterable<string>, role: string): void {
    for (const id of ids) {
      const c = this.get(id);
      if (!c || c.seenBy.includes(role)) continue;
      c.seenBy.push(role);
      for (const l of [...this.updateListeners]) l(c);
    }
  }

  markApplied(ids: Iterable<string>): void {
    const at = new Date().toISOString();
    for (const id of ids) {
      const c = this.get(id);
      if (!c || c.appliedAt) continue;
      c.appliedAt = at;
      for (const l of [...this.updateListeners]) l(c);
    }
  }

  /** Changes the brief has not absorbed (triage never saw them). */
  notInBrief(): ChangeRequest[] {
    return this.items.filter((c) => !c.seenBy.includes("triage"));
  }

  /** Changes the plan has not absorbed (no planner saw them). */
  notInPlan(): ChangeRequest[] {
    return this.items.filter((c) => !c.seenBy.some((r) => r === "planner" || r === "replanner"));
  }

  /** Changes not yet accounted for by both brief and plan. */
  unapplied(): ChangeRequest[] {
    return this.items.filter((c) => !c.appliedAt);
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  /**
   * Close the inbox if every change is applied; otherwise leave it open and return false. Synchronous,
   * so no change can slip in between the check and the close.
   */
  closeIfSettled(reason: string): boolean {
    if (this.unapplied().length) return false;
    this.closedReason = reason;
    return true;
  }

  close(reason: string): void {
    this.closedReason ??= reason;
  }
}

/** Prompt section listing every change so far. Empty when there are none. */
export function renderChanges(changes: readonly ChangeRequest[]): string {
  if (!changes.length) return "";
  return `

## Changes the user requested while this run was in progress
These arrived after the task above was written. They take precedence over the task, the brief and the plan wherever they conflict; later changes take precedence over earlier ones.
${changes.map((c) => `- ${c.id}: ${c.text.replace(/\n+/g, "\n  ")}`).join("\n")}`;
}

/** The user message delivered into a running agent session. */
export function steerMessage(c: Pick<ChangeRequest, "id" | "text">): string {
  return `[Change request ${c.id} from the user, sent while you were working]
${c.text}

Adjust what you are doing to follow this change. It overrides the original task where they conflict. Continue from where you are (keep useful work you have already done), then finish as instructed and call submit_result.`;
}

/** Prepended to a prompt when an agent is restarted after an interrupt. */
export const INTERRUPTED_NOTE = `NOTE: Your previous attempt at this step was interrupted by the user to change the request (see "Changes the user requested" below). Files may already contain edits from that interrupted attempt: check the current state of the files you need before editing, keep what still fits, and redo or undo what does not.

`;
