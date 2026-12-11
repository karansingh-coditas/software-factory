/**
 * API contract shared by the server and the web UI (the UI imports these types only).
 */
import type { HumanQuestion, Plan, ReviewFinding, TaskBrief, Tier } from "@factory/core";
import type { ChangeRequest, ChangeStatus, CommitPlan, FactoryStats, ReviewSummary, RunRecord, RunStatus, SourceInfo, StatusReport, UnitOutcome } from "@factory/orchestrator";

/** A mid-run change request as the UI shows it. */
export type ChangeView = ChangeRequest & { status: ChangeStatus };

/** POST /repos/inspect: a repository's name and branches, before starting a run. */
export type { SourceInfo };

/** GET /stats: metrics without the per-run list, plus the most recent runs for the chart. */
export type StatsResponse = Omit<FactoryStats, "runs"> & {
  recent: Pick<RunRecord, "runId" | "startedAt" | "repo" | "model" | "status" | "inputTokens" | "outputTokens" | "durationMs">[];
};

export type DisplayStatus = RunStatus | "running";

export interface RunListItem {
  runId: string;
  status: DisplayStatus;
  stage?: string;
  source: string;
  task: string;
  summary?: string;
  branch?: string;
  /** The branch the run started from, when one was chosen. */
  baseBranch?: string;
  startedAt: string;
  parentRunId?: string;
  /** Present when the run is archived (hidden from the default list; data kept). */
  archived?: { archivedAt: string; archivedBy: string };
}

export interface RunDetail extends RunListItem {
  running: boolean;
  error?: string;
  tier?: Tier;
  /** Display name and meaning of the tier (shown on hover). */
  tierInfo?: { label: string; description: string };
  brief?: TaskBrief;
  plan?: Plan;
  units?: UnitOutcome[];
  review?: ReviewSummary;
  questions?: HumanQuestion[];
  commitPlan?: CommitPlan;
  /** Change requests sent while the run was in progress. */
  changes?: ChangeView[];
  /** Status reports written every few minutes (FACTORY_REPORT_EVERY_MIN) and at the end, oldest first. */
  reports?: StatusReport[];
  /** The run's state allows these actions now. */
  actions: {
    /** Running and still taking change requests (until final checks and commit preparation). */
    change: boolean;
    answer: boolean;
    accept: boolean;
    retry: boolean;
    editCommits: boolean;
    approve: boolean;
    push: boolean;
    /** Pushed to GitHub, no PR yet: the user may open one. */
    pullRequest: boolean;
    cancel: boolean;
    archive: boolean;
    unarchive: boolean;
    /** Archived and not running: may be permanently deleted. */
    delete: boolean;
  };
  escalation?: { kind: string; reason: string; acceptedBy?: string };
  commits?: { sha: string; subject: string }[];
  pushedAt?: string;
  remoteUrl?: string | null;
  pullRequest?: { url: string; number: number; draft: boolean };
  usage?: { agentCalls: number; inputTokens: number; outputTokens: number };
  durationMs?: number;
  filesChanged?: { status: string; path: string }[];
  checks?: { kind: string; verdict: string }[];
  /** Checks that already failed before any change: the change was not validated against them. */
  baselineFailures?: string[];
  /** Where this run's repository scripts ran. */
  sandbox?: "container" | "host";
  assumptions?: TaskBrief["assumptions"];
  findings?: ReviewFinding[];
}

export interface ServerInfo {
  model: string;
  provider: string;
  homeDir: string;
  maxConcurrent: number;
  /** "container" when repository scripts run isolated; "host" when not; "refuse" when mode=container without an engine. */
  sandbox: "container" | "host" | "refuse";
  /** Untrusted remote sources are refused on the host unless the user ticks "trust". */
  untrustedPolicy: "refuse" | "allow";
}
