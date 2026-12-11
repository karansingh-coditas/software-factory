/**
 * Archiving hides a run from the default run list without touching its data: workspace, artifacts,
 * events and state stay exactly as they were, and restoring is instant. The marker is a separate file
 * so run records themselves stay immutable.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { audit, homeOfRunDir } from "./audit.ts";

export interface ArchiveMarker {
  archivedAt: string;
  archivedBy: string;
}

const markerFile = (runDir: string) => join(runDir, "archived.json");

export function archiveInfo(runDir: string): ArchiveMarker | undefined {
  const f = markerFile(runDir);
  if (!existsSync(f)) return undefined;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as ArchiveMarker;
  } catch {
    return { archivedAt: new Date(0).toISOString(), archivedBy: "unknown" };
  }
}

export const isArchived = (runDir: string) => existsSync(markerFile(runDir));

export function archiveRun(runDir: string, by: string): ArchiveMarker {
  const existing = archiveInfo(runDir);
  if (existing) return existing;
  const marker: ArchiveMarker = { archivedAt: new Date().toISOString(), archivedBy: by };
  writeFileSync(markerFile(runDir), JSON.stringify(marker, null, 2) + "\n");
  audit(homeOfRunDir(runDir), { actor: by, action: "run.archive", runId: runIdOf(runDir) });
  return marker;
}

export function unarchiveRun(runDir: string, by?: string): void {
  rmSync(markerFile(runDir), { force: true });
  audit(homeOfRunDir(runDir), { ...(by ? { actor: by } : {}), action: "run.unarchive", runId: runIdOf(runDir) });
}

const trashDir = (homeDir: string) => join(homeDir, "trash");
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;

/**
 * Permanently delete an archived run: its whole directory (workspace, artifacts, events, state).
 * Only archived runs can be deleted, so a run is always hidden first and removed on a second,
 * deliberate step. The audit log keeps a record that it existed and who deleted it.
 *
 * The run disappears immediately: its directory is renamed into <home>/trash (one cheap rename),
 * and the slow part (workspaces can hold node_modules / .venv) happens asynchronously so it never
 * blocks the caller. The returned promise settles when the files are actually gone.
 */
export function deleteArchivedRun(runDir: string, by: string): { removed: Promise<void> } {
  if (!isArchived(runDir)) throw new Error("Only archived runs can be deleted; archive the run first");
  const home = homeOfRunDir(runDir);
  const runId = runIdOf(runDir);
  let target = runDir;
  try {
    mkdirSync(trashDir(home), { recursive: true });
    target = join(trashDir(home), `${runId}-${Date.now().toString(36)}`);
    renameSync(runDir, target);
  } catch {
    // Rename refused (e.g. a file held open on Windows): delete in place instead.
    target = runDir;
    rmSync(runDir, RM_OPTS);
  }
  audit(home, { actor: by, action: "run.delete", runId });
  return { removed: target === runDir ? Promise.resolve() : rm(target, RM_OPTS) };
}

/** Finish deletions an earlier process started but did not complete (e.g. the server was stopped). */
export function purgeTrash(homeDir: string): Promise<void> {
  if (!existsSync(trashDir(homeDir))) return Promise.resolve();
  return rm(trashDir(homeDir), RM_OPTS).catch(() => undefined);
}

const runIdOf =(runDir: string) => runDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? runDir;
