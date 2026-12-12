/** Typed client for the factory server. The session token comes from the served page. */
import type { FactoryStatus, McpOverview, McpServerView, RepoEnvView, RunDetail, RunListItem, ServerInfo, SourceInfoWithEnv, StatsResponse } from "../../server/src/api.ts";

export type { FactoryStatus, McpOverview, McpServerView, RepoEnvView, RunDetail, RunListItem, ServerInfo, StatsResponse };
export type SourceInfo = SourceInfoWithEnv;
export type McpSpec = McpServerView["spec"];
const srv = (name: string) => `/mcp/servers/${encodeURIComponent(name)}`;

const metaToken = document.querySelector<HTMLMetaElement>('meta[name="factory-token"]')?.content ?? "";
// In `vite dev` the page is not served by the factory; allow ?token=... in the URL instead.
export const TOKEN = metaToken && metaToken !== "__FACTORY_TOKEN__" ? metaToken : new URLSearchParams(location.search).get("token") ?? "";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "x-factory-token": TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const data = text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string })?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  info: () => call<ServerInfo>("GET", "/info"),
  factoryStatus: () => call<FactoryStatus>("GET", "/factory-status"),
  pullRequest: (id: string, draft: boolean) => call<{ pullRequest: { url: string } }>("POST", `/runs/${id}/pr`, { draft }),
  stats: (sinceDays?: number) => call<StatsResponse>("GET", `/stats${sinceDays ? `?since=${sinceDays}` : ""}`),
  runs: (archived = false) => call<RunListItem[]>("GET", `/runs${archived ? "?archived=1" : ""}`),
  archive: (id: string) => call<RunDetail>("POST", `/runs/${id}/archive`),
  unarchive: (id: string) => call<RunDetail>("POST", `/runs/${id}/unarchive`),
  /** Permanently deletes an archived run. */
  deleteRun: (id: string) => call<{ ok: boolean }>("DELETE", `/runs/${id}`),
  run: (id: string) => call<RunDetail>("GET", `/runs/${id}`),
  diff: (id: string) => call<string>("GET", `/runs/${id}/diff`),
  log: (id: string, name: string) => call<string>("GET", `/runs/${id}/logs/${encodeURIComponent(name)}`),
  /** A repository's name and branches (no clone), before starting a run on it. */
  inspect: (repo: string) => call<SourceInfo>("POST", "/repos/inspect", { repo }),
  saveRepoEnv: (repo: string, content: string) => call<RepoEnvView>("POST", "/repos/env", { repo, content }),
  removeRepoEnv: (repo: string) => call<RepoEnvView>("POST", "/repos/env/remove", { repo }),
  start: (repo: string, task: string, trusted = false, branch?: string) =>
    call<{ runId: string }>("POST", "/runs", { repo, task, trusted, ...(branch ? { branch } : {}) }),
  cancel: (id: string) => call<{ ok: boolean }>("POST", `/runs/${id}/cancel`),
  /** Answer a non-blocking question of a running run (an option id, or free text). */
  answerQuestion: (id: string, questionId: string, answer: { optionId?: string; text?: string }) => call<unknown>("POST", `/runs/${id}/questions`, { questionId, ...answer }),
  /** Change what a running run is doing: "steer" reaches the agent after its current step; "interrupt" restarts that step. */
  requestChange: (id: string, text: string, mode: "steer" | "interrupt") => call<{ id: string }>("POST", `/runs/${id}/changes`, { text, mode }),
  answer: (id: string, answers: Record<string, string>) => call<{ runId: string }>("POST", `/runs/${id}/answer`, { answers }),
  retry: (id: string, guidance: string) => call<{ runId: string }>("POST", `/runs/${id}/retry`, { guidance }),
  accept: (id: string) => call<RunDetail>("POST", `/runs/${id}/accept`),
  editCommits: (id: string, commits: { id: string; subject: string; body: string }[]) => call<unknown>("PUT", `/runs/${id}/commit-plan`, { commits }),
  mergeCommit: (id: string, commitId: string) => call<unknown>("POST", `/runs/${id}/commit-plan/merge`, { id: commitId }),
  approve: (id: string) => call<RunDetail>("POST", `/runs/${id}/approve`),
  // ── MCP servers ──
  mcp: () => call<McpOverview>("GET", "/mcp"),
  mcpPut: (name: string, spec: McpSpec) => call<McpOverview>("PUT", srv(name), { spec }),
  mcpPatch: (name: string, change: { enabled?: boolean; agents?: string[]; tools?: { allow?: string[]; deny?: string[] } }) => call<McpOverview>("PATCH", srv(name), change),
  mcpRemove: (name: string) => call<McpOverview>("DELETE", srv(name)),
  mcpImport: (json: string, name?: string) => call<{ names: string[]; overview: McpOverview }>("POST", "/mcp/import", { json, ...(name ? { name } : {}) }),
  mcpTest: (name: string) => call<McpOverview>("POST", `${srv(name)}/test`),
  mcpLogin: (name: string) => call<{ url?: string; overview: McpOverview }>("POST", `${srv(name)}/login`),
  push: (id: string, confirmBranch: string, target: "branch" | "base" = "branch") => call<{ output: string; detail: RunDetail }>("POST", `/runs/${id}/push`, { confirmBranch, target }),
};

export interface StreamEvent {
  type: string;
  at: string;
  [k: string]: unknown;
}

/** Subscribe to a run's event stream (replay + live). Returns a close function. */
export function streamRun(id: string, onEvent: (e: StreamEvent) => void, onClosed: () => void): () => void {
  const es = new EventSource(`/api/runs/${id}/events?token=${encodeURIComponent(TOKEN)}`);
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data) as StreamEvent);
    } catch {
      /* ignore malformed */
    }
  };
  es.addEventListener("closed", () => {
    es.close();
    onClosed();
  });
  es.onerror = () => {
    // The server ends the stream after run_end; EventSource would reconnect and replay. Stop instead.
    es.close();
    onClosed();
  };
  return () => es.close();
}
