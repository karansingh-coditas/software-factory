/**
 * Audit log (BLUEPRINT §14.5): one append-only JSON line per security-relevant action, in
 * <FACTORY_HOME>/audit.jsonl. Together with each run's events.jsonl, approvals.json and Pi session
 * files it answers "who started, approved, trusted, pushed what, and when". Never contains secrets.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";

export type AuditAction =
  | "run.start"
  | "run.refused"
  | "run.cancel"
  | "commits.approve"
  | "push.approve"
  | "push.done"
  | "push.refused"
  | "pr.create"
  | "run.archive"
  | "run.unarchive"
  | "run.delete"
  | "credential.add"
  | "repo_env.set"
  | "repo_env.remove"
  | "credential.remove"
  | "credential.use";

export interface AuditEntry {
  at: string;
  /** Who acted, e.g. "alice (web)", "alice (cli)". */
  actor: string;
  action: AuditAction;
  runId?: string;
  detail?: Record<string, unknown>;
}

export function auditPath(homeDir: string): string {
  return join(homeDir, "audit.jsonl");
}

/** FACTORY_HOME for a run directory (<home>/runs/<id>). */
export function homeOfRunDir(runDir: string): string {
  return dirname(dirname(runDir));
}

export function defaultActor(channel: "cli" | "web" | "api" = "cli"): string {
  let name = "unknown";
  try {
    name = userInfo().username;
  } catch {
    /* no passwd entry */
  }
  return `${name} (${channel})`;
}

export function audit(homeDir: string, e: Omit<AuditEntry, "at" | "actor"> & { actor?: string }): void {
  const entry: AuditEntry = { at: new Date().toISOString(), actor: e.actor ?? defaultActor(), action: e.action, ...(e.runId ? { runId: e.runId } : {}), ...(e.detail ? { detail: e.detail } : {}) };
  try {
    mkdirSync(homeDir, { recursive: true });
    appendFileSync(auditPath(homeDir), JSON.stringify(entry) + "\n");
  } catch {
    /* auditing must never break the action it records */
  }
}

export function readAudit(homeDir: string, filter: { runId?: string; limit?: number } = {}): AuditEntry[] {
  const file = auditPath(homeDir);
  if (!existsSync(file)) return [];
  const all = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as AuditEntry];
      } catch {
        return [];
      }
    })
    .filter((e) => !filter.runId || e.runId === filter.runId);
  return filter.limit ? all.slice(-filter.limit) : all;
}
