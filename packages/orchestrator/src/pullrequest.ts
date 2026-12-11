/**
 * Pull requests (BLUEPRINT §15 P8): after a human-approved push, open a PR for the factory branch against
 * the default branch, with a description built from what the run recorded (brief, commits, checks,
 * review notes, assumptions). Only ever for a run that is already pushed; idempotent (an open PR for the
 * branch is reused).
 *
 * Auth: a token stored with `factory credentials add` for the repository (REST API), otherwise the
 * GitHub CLI (`gh`) if it is installed and logged in.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@factory/git";
import type { FactoryConfig } from "@factory/config";
import { audit, homeOfRunDir } from "./audit.ts";
import { credentialFor } from "./credentials.ts";
import { saveRunState, type RunState } from "./state.ts";
import type { RunResult } from "./types.ts";

export interface PullRequestInfo {
  url: string;
  number: number;
  draft: boolean;
  createdAt: string;
  /** "api" (stored token) or "gh" (GitHub CLI). */
  via: "api" | "gh";
}

export interface GitHubRepo {
  host: string;
  owner: string;
  repo: string;
}

/** owner/repo from an https, ssh or scp-style GitHub remote URL; undefined for anything else. */
export function parseGitHubRemote(url: string | null | undefined): GitHubRepo | undefined {
  if (!url) return undefined;
  const m =
    /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url) ??
    /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url) ??
    /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return undefined;
  const host = m[1]!.toLowerCase();
  // github.com and GitHub Enterprise hosts (which usually contain "github"); anything else is not GitHub.
  if (!/github/.test(host)) return undefined;
  return { host, owner: m[2]!, repo: m[3]! };
}

export const apiBaseFor = (host: string) => (host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`);
/** HTTPS URL of the repository, used to look up a stored token for ssh remotes too. */
export const httpsUrlOf = (r: GitHubRepo) => `https://${r.host}/${r.owner}/${r.repo}`;

function readJson<T>(file: string): T | undefined {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
  } catch {
    return undefined;
  }
}

/** Stored token for the repository behind a remote URL (ssh remotes are looked up by their https URL). */
export function githubTokenFor(config: Pick<FactoryConfig, "homeDir" | "secretKey">, remoteUrl: string | null | undefined): string | undefined {
  const repo = parseGitHubRemote(remoteUrl);
  return repo ? credentialFor(config, httpsUrlOf(repo))?.token : undefined;
}

export async function pullRequestContent(state: RunState): Promise<{ title: string; body: string }> {
  const summary = readJson<RunResult>(join(state.runDir, "artifacts", "run_summary.json"));
  const commits = state.commits?.length
    ? (await git(state.workspaceDir, ["log", "--reverse", "--format=%s", `${state.baseSha}..${state.commits.at(-1)}`])).stdout.trim().split("\n").filter(Boolean)
    : [];
  const title = (commits.length === 1 ? commits[0]! : state.brief.summary).slice(0, 72);
  const lines: string[] = [];
  lines.push("## Summary", "", state.brief.summary, "");
  if (state.brief.requirements.length) {
    lines.push("### Requirements", "", ...state.brief.requirements.map((r) => `- **${r.id}** ${r.text}`), "");
  }
  if (commits.length) lines.push("### Commits", "", ...commits.map((s) => `- ${s}`), "");
  const checks = summary?.validation?.comparisons ?? [];
  if (checks.length) {
    lines.push("### Validation", "", ...checks.map((c) => `- \`${c.id ?? c.kind}\`: ${c.verdict === "ok" ? "passes" : c.verdict === "fixed" ? "now passes (failed before)" : c.verdict === "still_failing" ? "fails, as it did before this change" : "NEW FAILURE"}`), "");
  }
  if (summary?.baselineFailures?.length) {
    lines.push(`> **Not fully validated:** ${summary.baselineFailures.map((b) => `\`${b}\``).join(", ")} already failed before this change, so regressions there could not be detected.`, "");
  }
  const notes = [...(summary?.review?.remaining ?? []), ...(summary?.review?.notes ?? [])];
  if (state.escalation?.acceptedBy) lines.push(`> **Accepted with open review findings** by ${state.escalation.acceptedBy}: ${state.escalation.reason}`, "");
  if (notes.length) lines.push("### Review notes", "", ...notes.slice(0, 10).map((f) => `- (${f.severity}, ${f.concern}) ${f.file ? `\`${f.file}\`: ` : ""}${f.problem}`), "");
  if (state.brief.assumptions.length) lines.push("### Assumptions", "", ...state.brief.assumptions.map((a) => `- (${a.impact}) ${a.text}`), "");
  const asked = summary?.askedQuestions ?? [];
  if (asked.length) {
    lines.push("### Questions the factory asked", "", ...asked.map((q) => {
      const rec = q.options.find((o) => o.id === q.recommendedOptionId)?.label ?? q.recommendedOptionId;
      const outcome = q.answer ? (q.answer.outcome === "kept_default" ? `answered: ${q.answer.text}` : `answered: ${q.answer.text} (applied as change ${q.answer.changeId})`) : `not answered; went with: ${rec}`;
      return `- ${q.question} — ${outcome}`;
    }), "");
  }
  lines.push("---", `Created by AI Software Factory (run \`${state.runId}\`); reviewed, validated and approved before push.`);
  return { title, body: lines.join("\n") };
}

type Fetch = typeof fetch;

async function viaApi(r: GitHubRepo, state: RunState, content: { title: string; body: string }, token: string, draft: boolean, apiBase: string, fetchImpl: Fetch): Promise<{ url: string; number: number; draft: boolean }> {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "ai-software-factory", "content-type": "application/json" };
  const base = `${apiBase}/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/pulls`;
  const existing = await fetchImpl(`${base}?state=open&head=${encodeURIComponent(`${r.owner}:${state.branch}`)}`, { headers });
  if (existing.ok) {
    const list = (await existing.json()) as { html_url: string; number: number; draft?: boolean }[];
    if (list[0]) return { url: list[0].html_url, number: list[0].number, draft: !!list[0].draft };
  }
  const res = await fetchImpl(base, { method: "POST", headers, body: JSON.stringify({ title: content.title, head: state.branch, base: state.baseBranch ?? state.defaultBranch, body: content.body, draft }) });
  const data = (await res.json().catch(() => ({}))) as { html_url?: string; number?: number; draft?: boolean; message?: string; errors?: { message?: string }[] };
  if (!res.ok || !data.html_url) {
    const detail = [data.message, ...(data.errors ?? []).map((e) => e.message)].filter(Boolean).join("; ");
    throw new Error(`GitHub refused the pull request (HTTP ${res.status}${detail ? `: ${detail}` : ""})${res.status === 403 || res.status === 404 ? ". The token needs 'Pull requests: read and write' on this repository." : ""}`);
  }
  return { url: data.html_url, number: data.number ?? 0, draft: !!data.draft };
}

function hasGh(): Promise<boolean> {
  return new Promise((resolve) => execFile("gh", ["--version"], { windowsHide: true, timeout: 10_000 }, (err) => resolve(!err)));
}

async function viaGh(r: GitHubRepo, state: RunState, content: { title: string; body: string }, draft: boolean): Promise<{ url: string; number: number; draft: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "sf-pr-"));
  const bodyFile = join(dir, "body.md");
  writeFileSync(bodyFile, content.body);
  try {
    const repoArg = r.host === "github.com" ? `${r.owner}/${r.repo}` : `${r.host}/${r.owner}/${r.repo}`;
    const args = ["pr", "create", "--repo", repoArg, "--head", state.branch, "--base", (state.baseBranch ?? state.defaultBranch)!, "--title", content.title, "--body-file", bodyFile, ...(draft ? ["--draft"] : [])];
    const out = await new Promise<string>((resolve, reject) =>
      execFile("gh", args, { windowsHide: true, timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (err, stdout, stderr) => (err ? reject(new Error(`gh pr create failed: ${stderr.trim() || err.message}`)) : resolve(stdout))),
    );
    const url = /https:\/\/\S+\/pull\/\d+/.exec(out)?.[0];
    if (!url) throw new Error(`gh pr create gave no PR URL: ${out.trim().slice(0, 200)}`);
    return { url, number: Number(/\/pull\/(\d+)/.exec(url)![1]), draft };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function createPullRequest(
  state: RunState,
  opts: { token?: string; draft?: boolean; actor?: string; apiBase?: string; fetchImpl?: Fetch; allowGh?: boolean } = {},
): Promise<{ state: RunState; pr: PullRequestInfo; created: boolean }> {
  if (state.pullRequest) return { state, pr: state.pullRequest, created: false };
  if (state.status !== "pushed") throw new Error(`Run ${state.runId} is ${state.status}; push the branch first (factory push ${state.runId}).`);
  if (!state.defaultBranch) throw new Error("The repository had no default branch when the run started (new project): there is nothing to open a pull request against. Merge or rename the pushed branch on GitHub instead.");
  const repo = parseGitHubRemote(state.remote.url);
  if (!repo) throw new Error(`The remote (${state.remote.url ?? "none"}) is not a GitHub repository; pull requests are supported for GitHub only.`);
  const content = await pullRequestContent(state);
  const draft = !!opts.draft;
  let made: { url: string; number: number; draft: boolean };
  let via: "api" | "gh";
  if (opts.token) {
    made = await viaApi(repo, state, content, opts.token, draft, opts.apiBase ?? apiBaseFor(repo.host), opts.fetchImpl ?? fetch);
    via = "api";
  } else if (opts.allowGh !== false && (await hasGh())) {
    made = await viaGh(repo, state, content, draft);
    via = "gh";
  } else {
    throw new Error(`No GitHub credentials for ${httpsUrlOf(repo)}. Store a token with: factory credentials add https://${repo.host}/${repo.owner}/ --username x-access-token   (or install and log in to the GitHub CLI, gh).`);
  }
  const pr: PullRequestInfo = { ...made, createdAt: new Date().toISOString(), via };
  const next: RunState = { ...state, pullRequest: pr, updatedAt: pr.createdAt };
  saveRunState(next);
  audit(homeOfRunDir(state.runDir), { ...(opts.actor ? { actor: opts.actor } : {}), action: "pr.create", runId: state.runId, detail: { url: pr.url, branch: state.branch, base: state.baseBranch ?? state.defaultBranch, via } });
  return { state: next, pr, created: true };
}
