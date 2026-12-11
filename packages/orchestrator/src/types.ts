import { randomBytes } from "node:crypto";
import type { Plan, ReviewFinding, TaskBrief, Tier, UnitResult } from "@factory/core";
import type { ChangedFile, CommitIdentity } from "@factory/git";
import type { AgentEvent, FactoryPiRuntime, RateLimitPolicy } from "@factory/pi-runtime";
import type { HygieneFinding, ValidationVerdict } from "@factory/validation";

export type Stage =
  | "prepare" | "analyze" | "triage" | "branch" | "explore" | "plan"
  | "bootstrap" | "implement" | "validate" | "analyze_failure" | "review" | "correct" | "hygiene" | "commit" | "learn"
  /** Folding a mid-run change request into the brief and the remaining plan. */
  | "replan";

export type RunEvent =
  | { type: "stage"; stage: Stage; status: "start" | "done" | "failed"; detail?: string }
  | { type: "info"; message: string }
  | { type: "warn"; message: string }
  | { type: "agent"; event: AgentEvent }
  | { type: "rate_limited"; role: string; waitMs: number; attempt: number }
  | { type: "check"; label: string; result: { id?: string; kind: string; command: string; ok: boolean; durationMs: number; tests?: import("@factory/validation").TestCounts } }
  | { type: "finding"; round: number; finding: ReviewFinding }
  /**
   * A mid-run change request moved: received, steered into / interrupting a running agent, delivered
   * (an agent took it into account), applied (brief and remaining plan updated), or rejected.
   */
  /** A non-blocking question an agent asked, answered or that closed with its default (questions.ts). */
  | { type: "question"; question: import("./questions.ts").RunQuestion; action: "asked" | "answered" | "closed" }
  /** A periodic status report (see report.ts). */
  | { type: "report"; report: import("./report.ts").StatusReport }
  | { type: "change"; change: import("./changes.ts").ChangeRequest; action: "received" | "steering" | "interrupting" | "delivered" | "applied" | "rejected"; detail?: string };

export type RunStatus =
  /** Reviewed and validated; a commit plan awaits the user's approval (default end of `factory run`). */
  | "awaiting_approval"
  | "committed"
  | "pushed"
  | "needs_input"
  /** A unit could not be made to pass its checks within budget, or blocking review findings remain. */
  | "escalated"
  | "validation_failed"
  | "no_changes"
  | "blocked_by_hygiene"
  | "cancelled"
  | "failed";

export interface UnitOutcome {
  unitId: string;
  title: string;
  status: "done" | "empty" | "failed";
  attempts: number;
  snapshot?: string;
  files: ChangedFile[];
  /** Files changed outside the unit's declared targets (scope fence; flagged, not blocked). */
  outOfScope: string[];
  result?: UnitResult;
}

export interface ReviewSummary {
  rounds: number;
  /** Findings that triggered corrections and are gone in the final review. */
  resolved: number;
  /** Actionable (blocking/major) findings still present at the end. */
  remaining: ReviewFinding[];
  /** Minor/nit findings, reported but never acted on. */
  notes: ReviewFinding[];
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  runDir: string;
  workspaceDir: string;
  defaultBranch?: string;
  /** The branch the work started from (the default branch unless another was chosen). */
  baseBranch?: string;
  baseSha?: string;
  branch?: string;
  commitSha?: string;
  commitMessage?: string;
  /** All commits created (oldest first), when committed. */
  commitShas?: string[];
  commitPlan?: import("./commitplan.ts").CommitPlan;
  brief?: TaskBrief;
  tier?: Tier;
  plan?: Plan;
  units?: UnitOutcome[];
  review?: ReviewSummary;
  filesChanged?: ChangedFile[];
  diffStat?: string;
  validation?: ValidationVerdict;
  /** Checks that already failed before any change: the change could not be validated against them. */
  baselineFailures?: string[];
  /** Where the repository's scripts ran: "container" (isolated) or "host" (not isolated). */
  sandbox?: "container" | "host";
  /** Lessons used during the run and learned from it. */
  learning?: import("./learn.ts").LearningSummary;
  hygiene?: HygieneFinding[];
  questions?: TaskBrief["questions"];
  /** Change requests the user sent while the run was in progress. */
  changes?: import("./changes.ts").ChangeRequest[];
  /** Non-blocking questions agents asked during the run (blocking ones are in `questions`). */
  askedQuestions?: import("./questions.ts").RunQuestion[];
  error?: string;
  usage: RunUsage;
  durationMs: number;
}

/** Per-role accounting: which agent roles cost what, and how reliably they produced a result. */
export interface RoleUsage {
  /** Model id the role ran on. */
  model: string;
  calls: number;
  /** Calls that ended without a valid result (no_result, error). */
  failed: number;
  inputTokens: number;
  outputTokens: number;
  /** Rejected submit_result attempts and "please submit" re-asks: signs a model struggles with a role. */
  invalidSubmissions: number;
  reasks: number;
  durationMs: number;
}

export interface RunUsage {
  agentCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** USD so far (see AgentUsage.costUsd); absent in runs from before cost tracking. */
  costUsd?: number;
  byRole?: Record<string, RoleUsage>;
}

export interface RunOptions {
  /** Git URL or local path of the repository. */
  source: string;
  /** Branch to start from (and open the pull request against). Default: the repository's default branch. */
  baseBranch?: string;
  task: string;
  rt: FactoryPiRuntime;
  identity?: CommitIdentity;
  /** Fix attempts per unit after its first implementation (BLUEPRINT: 3 attempts per unit in total). */
  maxFixAttempts?: number;
  /** Review → correction rounds before escalating (BLUEPRINT: 2). */
  maxReviewRounds?: number;
  /** "auto" (default) reviews every change; "off" skips review (A/B evaluation, cost control). */
  review?: "auto" | "off";
  /** Use the Failure Analyst to diagnose failing checks before each fix attempt (default true). */
  failureAnalysis?: boolean;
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
  /**
   * Create the planned commits immediately instead of stopping for approval (evals, scripted use).
   * Pushing is never automatic.
   */
  autoCommit?: boolean;
  /** Use this run id instead of generating one (lets a caller know the id before the run starts). */
  runId?: string;
  /** The run this one follows up (answers to its questions, or a retry with guidance). */
  parentRunId?: string;
  /**
   * The user vouches for this repository: its scripts may run on the host when no container engine
   * is available. Local paths and FACTORY_TRUSTED_SOURCES prefixes are trusted without this.
   */
  trusted?: boolean;
  /** Who started the run, for the audit log (default: OS user via CLI). */
  actor?: string;
  /**
   * Learning from runs: "auto" (default) records measured facts and asks the Curator after runs that
   * struggled; "observe" records measured facts only; "off" neither reads nor writes lessons.
   */
  learn?: "auto" | "observe" | "off";
  /** Test hook: force a container engine (or null for none) instead of detecting one. */
  containerEngine?: "docker" | "podman" | null;
  onEvent?: (e: RunEvent) => void;
  signal?: AbortSignal;
  /** Milliseconds between status reports (default: FACTORY_REPORT_EVERY_MIN; 0 = final report only). */
  reportEveryMs?: number;
  /** Non-blocking questions of this run (the server keeps one per active run; must use `changes`). */
  questions?: import("./questions.ts").QuestionBoard;
  /** Where mid-run change requests arrive (the server keeps one per active run). */
  changes?: import("./changes.ts").ChangeInbox;
}

/** Written when a run starts (runs/<id>/meta.json): enough to list and describe any run. */
export interface RunMeta {
  runId: string;
  source: string;
  /** The branch the run started from, when one was chosen (follow-ups reuse it). */
  baseBranch?: string;
  task: string;
  startedAt: string;
  parentRunId?: string;
  trusted?: boolean;
  /** Model id used by default, and per-role overrides (LLM_MODEL_ID_<ROLE>). */
  model?: string;
  roleModels?: Record<string, string>;
}

export const DEFAULT_IDENTITY: CommitIdentity = { name: "AI Software Factory", email: "factory@localhost" };

export function newRunId(now = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
  return `${ts}-${randomBytes(3).toString("hex")}`;
}

/** Character budget for the context pack: ~35 % of the context window at ~3.5 chars/token. */
export const contextBudgetChars = (contextWindow: number) => Math.floor(contextWindow * 0.35 * 3.5);

const COMMIT_TYPE: Record<string, string> = { bugfix: "fix", feature: "feat", refactor: "refactor", chore: "chore", docs: "docs", new_project: "feat" };

export function buildCommitMessage(brief: TaskBrief, runId: string, extra: { units?: UnitOutcome[]; reviewNotes?: ReviewFinding[] } = {}): string {
  const type = COMMIT_TYPE[brief.taskType] ?? "chore";
  let summary = brief.summary.trim().replace(/\.$/, "");
  summary = summary.charAt(0).toLowerCase() + summary.slice(1);
  const max = 72 - type.length - 2;
  const subject = `${type}: ${summary.length > max ? `${summary.slice(0, max - 1).trimEnd()}…` : summary}`;
  const parts = [subject, brief.requirements.map((r) => `- ${r.text}`).join("\n")];
  const done = extra.units?.filter((u) => u.status === "done") ?? [];
  if (done.length > 1) parts.push(`Units:\n${done.map((u) => `- ${u.unitId} ${u.title}`).join("\n")}`);
  if (extra.reviewNotes?.length) {
    parts.push(`Review notes (accepted):\n${extra.reviewNotes.map((f) => `- [${f.severity}] ${f.file ? `${f.file}: ` : ""}${f.problem}`).join("\n")}`);
  }
  parts.push(`Factory-Run: ${runId}`);
  return `${parts.join("\n\n")}\n`;
}
