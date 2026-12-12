/** Read models for the UI, assembled from a run's directory plus the manager's live state. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeTier, TIER_INFO, type HumanQuestion, type Plan, type TaskBrief } from "@factory/core";
import { git } from "@factory/git";
import { archiveInfo, baseBranchOf, changeStatus, parseGitHubRemote, type ChangeRequest, type CommitPlan, type RunQuestion, type StatusReport, type ReviewSummary, type RunMeta, type RunResult, type RunState } from "@factory/orchestrator";
import type { RunDetail, RunListItem } from "./api.ts";
import type { RunManager } from "./manager.ts";

const readJson = <T>(p: string): T | undefined => {
  try {
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
};

export const runsDir = (homeDir: string) => join(homeDir, "runs");

function listItem(homeDir: string, runId: string, manager: RunManager): RunListItem | undefined {
  const dir = join(runsDir(homeDir), runId);
  const meta = readJson<RunMeta>(join(dir, "meta.json"));
  if (!meta) return undefined; // runs from before meta.json existed are not listed
  const state = readJson<RunState>(join(dir, "state.json"));
  const summary = readJson<RunResult>(join(dir, "artifacts", "run_summary.json"));
  const brief = readJson<TaskBrief>(join(dir, "artifacts", "task_brief.json"));
  const running = manager.isActive(runId);
  const stage = manager.stageOf(runId);
  const branch = state?.branch ?? summary?.branch;
  const baseBranch = meta.baseBranch ?? state?.baseBranch ?? summary?.baseBranch;
  const archived = archiveInfo(dir);
  return {
    runId,
    status: running ? "running" : state?.status ?? summary?.status ?? "failed",
    ...(stage ? { stage } : {}),
    source: meta.source,
    task: meta.task,
    ...(brief?.summary ? { summary: brief.summary } : {}),
    ...(brief?.title?.trim() ? { title: brief.title.trim() } : {}),
    ...(branch ? { branch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    startedAt: meta.startedAt,
    ...(meta.parentRunId ? { parentRunId: meta.parentRunId } : {}),
    ...(archived ? { archived } : {}),
  };
}

/** Active (unarchived) runs by default; only archived runs when `archived` is true. */
export function listRunItems(homeDir: string, manager: RunManager, opts: { archived?: boolean } = {}): RunListItem[] {
  const dir = runsDir(homeDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((id) => listItem(homeDir, id, manager))
    .filter((x): x is RunListItem => !!x)
    .filter((x) => !!x.archived === !!opts.archived)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export async function runDetail(homeDir: string, runId: string, manager: RunManager): Promise<RunDetail | undefined> {
  const item = listItem(homeDir, runId, manager);
  if (!item) return undefined;
  const dir = join(runsDir(homeDir), runId);
  const art = (n: string) => join(dir, "artifacts", n);
  const state = readJson<RunState>(join(dir, "state.json"));
  const summary = readJson<RunResult>(art("run_summary.json"));
  const brief = readJson<TaskBrief>(art("task_brief.json"));
  const planFile = readJson<{ tier: RunDetail["tier"]; plan: Plan }>(art("plan.json"));
  const review = readJson<ReviewSummary>(art("review_summary.json"));
  const commitPlan = readJson<CommitPlan>(join(dir, "commit_plan.json"));
  const running = item.status === "running";
  const status = item.status;
  const reports = readJson<StatusReport[]>(art("status_reports.json")) ?? [];
  const live = manager.changesOf(runId);
  const liveQuestions = manager.questionsOf(runId);
  const askedQuestions = [...(liveQuestions?.questions ?? readJson<RunQuestion[]>(art("questions.json")) ?? [])];
  const changes = (live?.changes ?? readJson<ChangeRequest[]>(art("change_requests.json")) ?? []).map((c) => ({ ...c, status: changeStatus(c) }));

  let commits: RunDetail["commits"];
  if (state?.commits?.length) {
    const log = await git(state.workspaceDir, ["log", "--reverse", "--format=%H%x09%s", `${state.baseSha}..${state.branch}`], { allowFailure: true });
    commits = log.stdout.split("\n").filter(Boolean).map((l) => {
      const [sha, subject] = l.split("\t");
      return { sha: sha!, subject: subject ?? "" };
    });
  }
  const questions = (summary?.questions ?? []) as HumanQuestion[];
  const tier = normalizeTier(state?.tier ?? planFile?.tier ?? summary?.tier);
  const errorText = summary?.error ?? state?.escalation?.reason;

  return {
    ...item,
    running,
    ...(errorText ? { error: errorText } : {}),
    ...(tier ? { tier, tierInfo: TIER_INFO[tier] } : {}),
    ...(brief ? { brief: { ...brief, tier: normalizeTier(brief.tier) ?? brief.tier }, assumptions: brief.assumptions } : {}),
    ...(planFile?.plan ? { plan: planFile.plan } : {}),
    ...(summary?.units ? { units: summary.units } : {}),
    ...(review ? { review, findings: [...review.remaining, ...review.notes] } : {}),
    ...(questions.length ? { questions } : {}),
    ...(commitPlan ? { commitPlan } : {}),
    ...(changes.length ? { changes } : {}),
    ...(askedQuestions.length ? { askedQuestions } : {}),
    ...(reports.length ? { reports } : {}),
    ...(state?.escalation ? { escalation: state.escalation } : {}),
    ...(commits ? { commits } : {}),
    ...(state?.pushedAt ? { pushedAt: state.pushedAt } : {}),
    ...(state?.pushedTo ? { pushedTo: { target: state.pushedTo.target, branch: state.pushedTo.branch, merged: state.pushedTo.merged } } : {}),
    ...(state && baseBranchOf(state) ? { pushBase: baseBranchOf(state)! } : {}),
    ...(state ? { remoteUrl: state.remote.url } : {}),
    ...(state?.pullRequest ? { pullRequest: { url: state.pullRequest.url, number: state.pullRequest.number, draft: state.pullRequest.draft } } : {}),
    ...(summary?.usage ? { usage: summary.usage } : {}),
    ...(summary?.durationMs ? { durationMs: summary.durationMs } : {}),
    ...(summary?.filesChanged ? { filesChanged: summary.filesChanged } : {}),
    ...(summary?.validation ? { checks: summary.validation.comparisons.map((c) => ({ kind: c.id ?? c.kind, verdict: c.verdict })) } : {}),
    ...(summary?.baselineFailures?.length ? { baselineFailures: summary.baselineFailures } : {}),
    ...(summary?.sandbox ? { sandbox: summary.sandbox } : {}),
    actions: {
      change: running && !!live?.open,
      answerQuestions: running && !!liveQuestions?.open,
      answer: status === "needs_input" && questions.length > 0,
      accept: status === "escalated" && !!state?.escalation,
      retry: ["escalated", "failed", "validation_failed", "no_changes", "cancelled", "blocked_by_hygiene"].includes(status),
      editCommits: status === "awaiting_approval" && !!commitPlan,
      approve: status === "awaiting_approval" && !!commitPlan,
      push: status === "committed",
      pullRequest: status === "pushed" && state?.pushedTo?.target !== "base" && !state?.pullRequest && !!state?.defaultBranch && !!parseGitHubRemote(state?.remote.url),
      cancel: running,
      archive: !running && !item.archived,
      unarchive: !!item.archived,
      delete: !!item.archived && !running,
    },
  };
}

/** The reviewed change: base..final when state exists, else the patch artifact. */
export async function runDiff(homeDir: string, runId: string): Promise<string> {
  const dir = join(runsDir(homeDir), runId);
  const state = readJson<RunState>(join(dir, "state.json"));
  if (state) {
    const r = await git(state.workspaceDir, ["diff", "--no-color", "--no-ext-diff", state.baseSha, state.finalSnapshot], { allowFailure: true });
    if (r.code === 0) return r.stdout;
  }
  const patch = join(dir, "artifacts", "change.patch");
  return existsSync(patch) ? readFileSync(patch, "utf8") : "";
}

/** Events of a finished run, from its log. */
export function storedEvents(homeDir: string, runId: string): unknown[] {
  const f = join(runsDir(homeDir), runId, "events.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}
