/**
 * API contract shared by the server and the web UI (the UI imports these types only).
 */
import type { HumanQuestion, Plan, ReviewFinding, TaskBrief, Tier } from "@factory/core";
import type { ChangeRequest, ChangeStatus, CommitPlan, FactoryStats, ReviewSummary, RunRecord, RunStatus, RunQuestion, SourceInfo, StatusReport, UnitOutcome } from "@factory/orchestrator";

/** A mid-run change request as the UI shows it. */
export type ChangeView = ChangeRequest & { status: ChangeStatus };

/** POST /repos/inspect: a repository's name and branches, before starting a run. */
export type { SourceInfo };

/** The .env saved for a repository (names only; values never leave the server). */
export interface RepoEnvView {
  /** False when FACTORY_SECRET_KEY is not set: nothing can be saved. */
  storage: boolean;
  saved?: { names: string[]; updatedAt: string };
}

/** POST /repos/inspect also says whether a .env is saved for the repository. */
export type SourceInfoWithEnv = SourceInfo & { env: RepoEnvView };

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
  /** Short heading (2-5 words) from the brief; older runs have none. */
  title?: string;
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
  /** Non-blocking questions agents asked (answer them while the run works). */
  askedQuestions?: RunQuestion[];
  /** Status reports written every few minutes (FACTORY_REPORT_EVERY_MIN) and at the end, oldest first. */
  reports?: StatusReport[];
  /** The run's state allows these actions now. */
  actions: {
    /** Running and still taking change requests (until final checks and commit preparation). */
    change: boolean;
    /** Running and its open questions can still be answered. */
    answerQuestions: boolean;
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
  /** Where the push went: the factory branch, or the base branch (merged: via a merge commit because it had moved). */
  pushedTo?: { target: "branch" | "base"; branch: string; merged: boolean };
  /** The branch "merge and push" lands the commits on (the run's base branch). */
  pushBase?: string;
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

/** GET /factory-status: whether the factory is idle or working, and how its last idle heartbeat went. */
export interface FactoryStatus {
  state: "idle" | "working";
  activeRuns: number;
  /** "Software factory is idle, waiting for a project" or "2 runs working". */
  now: string;
  /** FACTORY_FLOOR_URL and FACTORY_FLOOR_TOKEN are set. */
  heartbeats: boolean;
  /** The latest idle heartbeat sent to the factory floor (absent before the first one, or when heartbeats are off). */
  lastIdleHeartbeat?: { ok: boolean; at: string; status?: number; error?: string };
}

/** GET /mcp: the MCP servers agents may use (secrets masked). */
export interface McpOverview {
  configPath: string;
  /** FACTORY_SECRET_KEY is set: literal tokens can be stored (encrypted). */
  canEncrypt: boolean;
  roles: string[];
  defaultAgents: string[];
  defaultDeny: string[];
  /** Send this as a value to keep a stored secret unchanged. */
  keepSecret: string;
  servers: McpServerView[];
}

export interface McpServerView {
  name: string;
  kind: "local" | "remote";
  /** Command line, or URL. */
  target: string;
  /** Stored settings, secrets masked as "••••••". */
  spec: import("@factory/config").McpServerSpec;
  enabled: boolean;
  agents: string[];
  allow: string[];
  deny: string[];
  description?: string;
  /** A remote server without an Authorization header: sign in with OAuth. */
  oauth: boolean;
  signingIn: boolean;
  /** Last connection test (this server process). */
  status?: { ok: boolean; state: string; tools: string[]; error?: string; at: string };
  /** Why agents cannot use it now (e.g. a ${VAR} that is not set). */
  problem?: string;
}
