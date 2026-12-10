/**
 * Archiving hides a run from the default run list without touching its data: workspace, artifacts,
 * events and state stay exactly as they were, and restoring is instant. The marker is a separate file
 * so run records themselves stay immutable.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const runIdOf = (runDir: string) => runDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? runDir;
