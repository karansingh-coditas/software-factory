// Persistent per-project tool environments (venvs, JVM/.NET caches) shared between runs of the same source.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const ENV_MAX_AGE_DAYS = 60;
const LOCK_MAX_AGE_MS = 6 * 3_600_000;

function normalizeSource(source: string): string {
  let s = source.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      u.username = "";
      u.password = "";
      return `${u.host.toLowerCase()}${u.pathname}`.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    } catch { /* fall through to path handling */ }
  }
  const scp = /^[A-Za-z0-9_.-]+@([A-Za-z0-9_.-]+):(?![/][/])(.*)$/.exec(s);
  if (scp) return (scp[1]!.toLowerCase() + "/" + scp[2]!.replace(/^[/]+/, "")).replace(/[/]+$/, "").replace(/[.]git$/i, "").replace(/[/]+$/, "");
  s = s.replace(/^file:\/\/\/?(?=[a-z]:)/i, "").replace(/^file:\/\//i, "");
  s = resolve(s).split("\\").join("/").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

/** "<name>-<8 hex>" — name: last path/URL segment without .git, [^\w.-]→"_", ≤40 chars; hex: sha1 of the normalized source. */
export function envKey(source: string): string {
  const norm = normalizeSource(source);
  const segs = norm.split("/").filter(Boolean);
  const name = (segs[segs.length - 1] ?? "project").replace(/\.git$/i, "").replace(/[^\w.-]/g, "_").slice(0, 40) || "project";
  return `${name}-${createHash("sha1").update(norm).digest("hex").slice(0, 8)}`;
}

export interface ProjectEnv { dir: string; shared: boolean; release(): void }

interface Lock { runId: string; pid: number; at: number }

function readLock(path: string): Lock | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as Lock; } catch { return undefined; }
}

function lockIsLive(path: string, now = Date.now()): boolean {
  if (!existsSync(path)) return false;
  const l = readLock(path);
  if (!l || typeof l.pid !== "number" || typeof l.at !== "number") return false;
  if (now - l.at > LOCK_MAX_AGE_MS) return false;
  try { process.kill(l.pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function tryCreateLock(path: string, runId: string): boolean {
  try {
    const fd = openSync(path, "wx");
    try { writeFileSync(fd, JSON.stringify({ runId, pid: process.pid, at: Date.now() } satisfies Lock)); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}

/** Locks <home>/envs/<key>/ for this run (shared:true), or returns fallbackDir (shared:false) when another live run holds it. */
export function acquireProjectEnv(homeDir: string, source: string, runId: string, fallbackDir: string): ProjectEnv {
  const dir = join(homeDir, "envs", envKey(source));
  const lockPath = join(dir, ".lock");
  const fallback: ProjectEnv = { dir: fallbackDir, shared: false, release() {} };
  try {
    mkdirSync(dir, { recursive: true });
    if (!tryCreateLock(lockPath, runId)) {
      if (lockIsLive(lockPath)) return fallback;
      rmSync(lockPath, { force: true });
      if (!tryCreateLock(lockPath, runId)) return fallback;
    }
  } catch {
    return fallback;
  }
  try {
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ source, lastUsedAt: new Date().toISOString() }, null, 2) + "\n");
  } catch {
    // We hold the lock but will not use the env: release it so later runs are not locked out.
    try { if (readLock(lockPath)?.runId === runId) rmSync(lockPath, { force: true }); } catch { /* best effort */ }
    return fallback;
  }
  let released = false;
  return {
    dir,
    shared: true,
    release() {
      if (released) return;
      released = true;
      if (readLock(lockPath)?.runId === runId) rmSync(lockPath, { force: true });
    },
  };
}

/** Deletes unlocked envs whose lastUsedAt (meta.json; else dir mtime) is older than maxAgeDays. Returns removed keys. */
export function pruneProjectEnvs(homeDir: string, opts: { maxAgeDays?: number; now?: number } = {}): string[] {
  const root = join(homeDir, "envs");
  const now = opts.now ?? Date.now();
  const maxAge = (opts.maxAgeDays ?? ENV_MAX_AGE_DAYS) * 86_400_000;
  const removed: string[] = [];
  let keys: string[];
  try { keys = readdirSync(root); } catch { return removed; }
  for (const key of keys) {
    const dir = join(root, key);
    try {
      if (!statSync(dir).isDirectory()) continue;
      if (lockIsLive(join(dir, ".lock"), now)) continue;
      let last = NaN;
      try { last = Date.parse((JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { lastUsedAt?: string }).lastUsedAt ?? ""); } catch { /* use mtime */ }
      if (Number.isNaN(last)) last = statSync(dir).mtimeMs;
      if (now - last > maxAge) {
        rmSync(dir, { recursive: true, force: true });
        removed.push(key);
      }
    } catch { /* leave it */ }
  }
  return removed;
}
