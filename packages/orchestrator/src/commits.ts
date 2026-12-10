/**
 * Commit preparation (plan + messages) and approval (composition), BLUEPRINT §2 COMMIT_PREP →
 * AWAITING_APPROVAL → COMMITTING.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  composerSpec,
  detectMessageStyle,
  fallbackMessage,
  renderComposerPrompt,
  type CommitDraft,
  type CommitMessages,
} from "@factory/agents";
import { diffBetween, recentSubjects } from "@factory/git";
import type { ReviewFinding } from "@factory/core";
import type { AgentOutcome, AgentSpec } from "@factory/pi-runtime";
import type { Static, TSchema } from "typebox";
import { defaultGroupings, deriveGroups, readCommitPlan, REVIEW_GROUP, validateCommitPlan, type CommitPlan } from "./commitplan.ts";
import { composeCommits } from "./compose.ts";
import { saveRunState, type RunState } from "./state.ts";
import { audit, homeOfRunDir } from "./audit.ts";

export const commitPlanPath = (state: RunState) => join(state.runDir, "commit_plan.json");

type Invoke = <S extends TSchema>(spec: AgentSpec<S>, prompt: string) => Promise<AgentOutcome<Static<S>>>;

/** Build the commit plan (groups + messages) and write it to runs/<id>/commit_plan.json. */
export async function prepareCommitPlan(state: RunState, task: string, invoke?: Invoke, acceptedFindings: ReviewFinding[] = []): Promise<CommitPlan> {
  const ws = state.workspaceDir;
  const groupings = await defaultGroupings(state);
  const groups = await deriveGroups(state, groupings);
  const unitById = new Map(state.units.map((u) => [u.unitId, u]));
  const ids = groups.map((_, i) => `C${i + 1}`);

  let prev = state.baseSha;
  const drafts: CommitDraft[] = [];
  for (const [i, g] of groups.entries()) {
    const end = i === groups.length - 1 ? state.finalSnapshot : g.snapshot;
    const diff = g.files.length ? await diffBetween(ws, prev, end) : "";
    drafts.push({
      id: ids[i]!,
      units: g.unitIds.filter((id) => id !== REVIEW_GROUP).map((id) => ({ title: unitById.get(id)!.title, intent: unitById.get(id)!.intent })),
      files: g.files,
      insertions: g.insertions,
      deletions: g.deletions,
      diffExcerpt: diff.slice(0, 1800),
    });
    prev = end;
  }

  const style = detectMessageStyle(state.defaultBranch ? await recentSubjects(ws, state.baseSha) : []);
  let messages: CommitMessages["messages"] | undefined;
  if (invoke) {
    const out = await invoke(composerSpec(ids, style), renderComposerPrompt({ task, drafts, style }));
    if (out.ok) messages = out.value.messages;
  }

  const plan: CommitPlan = {
    version: 1,
    runId: state.runId,
    branch: state.branch,
    baseSha: state.baseSha,
    finalSnapshot: state.finalSnapshot,
    finalTreeSha: state.finalTreeSha,
    commits: groups.map((g, i) => {
      const fallback = fallbackMessage(drafts[i]!, state.brief.taskType, style, g.unitIds.length === 1 && g.unitIds[0] === REVIEW_GROUP);
      const m = messages?.find((x) => x.id === ids[i]);
      return {
        id: ids[i]!,
        unitIds: g.unitIds,
        files: g.files,
        insertions: g.insertions,
        deletions: g.deletions,
        subject: m?.subject.trim() || fallback.subject,
        body: m ? m.body.trim() : fallback.body,
        editedByUser: false,
      };
    }),
  };
  // Review findings accepted without a fix are recorded where they will be read: the last commit's body.
  if (acceptedFindings.length) {
    const last = plan.commits.at(-1)!;
    const notes = acceptedFindings.map((f) => `- [${f.severity}] ${f.file ? `${f.file}: ` : ""}${f.problem}`).join("\n");
    last.body = `${last.body ? `${last.body}\n\n` : ""}Review notes (accepted):\n${notes}`;
  }
  writeFileSync(commitPlanPath(state), JSON.stringify(plan, null, 2) + "\n");
  return plan;
}

export function loadCommitPlan(state: RunState): CommitPlan {
  const p = commitPlanPath(state);
  if (!existsSync(p)) throw new Error(`No commit plan for run ${state.runId}`);
  return readCommitPlan(p);
}

export function saveCommitPlan(state: RunState, plan: CommitPlan): void {
  writeFileSync(commitPlanPath(state), JSON.stringify(plan, null, 2) + "\n");
}

/**
 * A human accepts an escalated change as-is (blocking review findings stay recorded in the commit
 * message). The run then proceeds to normal approval; nothing is committed by accepting.
 */
export function acceptEscalation(state: RunState, by: string): RunState {
  if (state.status !== "escalated" || !state.escalation) throw new Error(`Run ${state.runId} is ${state.status}; there is no escalation to accept`);
  const next: RunState = { ...state, status: "awaiting_approval", escalation: { ...state.escalation, acceptedBy: by, acceptedAt: new Date().toISOString() } };
  saveRunState(next);
  return next;
}

/** Approve: validate the (possibly edited) plan, compose the commits, verify, record. */
export async function approveCommits(state: RunState, actor?: string): Promise<{ state: RunState; shas: string[] }> {
  if (state.status !== "awaiting_approval") throw new Error(`Run ${state.runId} is ${state.status}, not awaiting approval`);
  audit(homeOfRunDir(state.runDir), { ...(actor ? { actor } : {}), action: "commits.approve", runId: state.runId, detail: { branch: state.branch } });
  const plan = loadCommitPlan(state);
  const hasReview = plan.commits.some((c) => c.unitIds.includes(REVIEW_GROUP));
  const problems = validateCommitPlan(plan, state, hasReview);
  if (problems.length) throw new Error(`Commit plan is invalid:\n  - ${problems.join("\n  - ")}`);
  const shas = await composeCommits(state, plan);
  const next: RunState = { ...state, status: "committed", commits: shas, approvedAt: new Date().toISOString() };
  saveRunState(next);
  return { state: next, shas };
}
