/**
 * Git service (BLUEPRINT §11). Every call is `git` via execFile with an argument array — never a shell.
 *
 * P1 scope: clone, inspect, branch, diff, local commit. There is deliberately NO push function here yet;
 * pushing arrives in P4 behind an approval token and the pre-push guard.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class GitError extends Error {
  constructor(message: string, public readonly args: string[], public readonly stderr: string) {
    super(message);
    this.name = "GitError";
  }
}

/** Branches the factory may never commit to, regardless of the detected default branch. */
export const PROTECTED_BRANCH_PATTERNS = [/^main$/, /^master$/, /^develop$/, /^release\//, /^HEAD$/];
export const FACTORY_BRANCH_PREFIX = "factory/";

export function git(cwd: string, args: string[], opts: { allowFailure?: boolean } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        // Never block on an interactive credential prompt; use whatever helper the host already has.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        if (err && !opts.allowFailure) {
          reject(new GitError(`git ${args[0]} failed: ${stderr.trim() || err.message}`, args, stderr));
          return;
        }
        resolve({ stdout, stderr, code });
      },
    );
  });
}

const out = async (cwd: string, args: string[]) => (await git(cwd, args)).stdout.trim();

/** Reject sources that git would parse as options (argument injection via "--upload-pack=..."). */
export function assertSafeSource(source: string): void {
  if (!source || source.startsWith("-")) throw new GitError(`Refusing suspicious repository source "${source}"`, [], "");
  if (/^ext::/i.test(source)) throw new GitError("The ext:: transport is not allowed", [], "");
}

export async function cloneRepo(source: string, dest: string): Promise<void> {
  assertSafeSource(source);
  // core.autocrlf=false: the workspace holds the repository's exact bytes on every OS, so diffs, snapshots
  // and agent edits never pick up host-dependent line-ending conversions (.gitattributes still applies).
  await git(process.cwd(), ["clone", "--no-recurse-submodules", "-c", "core.autocrlf=false", "--", source, dest]);
}

export interface GitState {
  empty: boolean;
  headSha: string | null;
  currentBranch: string | null;
  defaultBranch: string | null;
  dirty: string[];
  hasSubmodules: boolean;
  usesLfs: boolean;
}

export async function inspectRepo(ws: string): Promise<GitState> {
  const head = await git(ws, ["rev-parse", "--verify", "-q", "HEAD"], { allowFailure: true });
  const empty = head.code !== 0;
  const currentBranch = (await git(ws, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFailure: true })).stdout.trim() || null;
  const originHead = (await git(ws, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], { allowFailure: true })).stdout.trim();
  const defaultBranch = originHead ? originHead.replace(/^origin\//, "") : currentBranch;
  const dirty = (await git(ws, ["status", "--porcelain=v1", "--untracked-files=all"])).stdout.split("\n").filter(Boolean);
  const attrs = join(ws, ".gitattributes");
  return {
    empty,
    headSha: empty ? null : head.stdout.trim(),
    currentBranch,
    defaultBranch,
    dirty,
    hasSubmodules: existsSync(join(ws, ".gitmodules")),
    usesLfs: existsSync(attrs) && /filter=lfs/.test(readFileSync(attrs, "utf8")),
  };
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[./\\:]+/g, " ") // "src/strings.js" → "src strings js", not "srcstringsjs"
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max)
    .replace(/-$/, "");
  return slug || "task";
}

export function factoryBranchName(taskType: string, summary: string, runId: string): string {
  return `${FACTORY_BRANCH_PREFIX}${slugify(taskType, 12)}-${slugify(summary)}-${runId.slice(-6)}`;
}

export function isProtectedBranch(name: string, defaultBranch: string | null): boolean {
  return name === defaultBranch || PROTECTED_BRANCH_PATTERNS.some((p) => p.test(name));
}

async function branchExists(ws: string, name: string): Promise<boolean> {
  const local = await git(ws, ["show-ref", "--verify", "-q", `refs/heads/${name}`], { allowFailure: true });
  if (local.code === 0) return true;
  const remote = await git(ws, ["show-ref", "--verify", "-q", `refs/remotes/origin/${name}`], { allowFailure: true });
  return remote.code === 0;
}

/** Create and switch to a new factory branch. Never reuses an existing name: bumps a numeric suffix. */
export async function createWorkingBranch(ws: string, desired: string, defaultBranch: string | null): Promise<string> {
  if (!desired.startsWith(FACTORY_BRANCH_PREFIX)) throw new GitError(`Working branches must start with ${FACTORY_BRANCH_PREFIX}`, [], "");
  let name = desired;
  for (let i = 2; await branchExists(ws, name); i++) name = `${desired}-${i}`;
  if (isProtectedBranch(name, defaultBranch)) throw new GitError(`Refusing to use protected branch ${name}`, [], "");
  await git(ws, ["switch", "-c", name]);
  return name;
}

export interface ChangedFile {
  status: string; // porcelain XY
  path: string;
}

/** Stage everything and describe the change against HEAD. */
export async function stageAndDiff(ws: string): Promise<{ files: ChangedFile[]; patch: string; stat: string }> {
  await git(ws, ["add", "-A"]);
  const names = (await git(ws, ["diff", "--cached", "--name-status", "-z", "--no-renames"])).stdout.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i]!, path: names[i + 1]!.replace(/\\/g, "/") });
  const patch = (await git(ws, ["diff", "--cached", "--no-color", "--no-ext-diff"])).stdout;
  const stat = await out(ws, ["diff", "--cached", "--stat", "--no-color"]);
  return { files, patch, stat };
}

export interface CommitIdentity {
  name: string;
  email: string;
}

/**
 * Commit the staged change on the current branch. Refuses if the current branch is not a factory branch,
 * is protected, or equals the default branch. The identity is passed per-command; repo config is untouched.
 */
export async function commitStaged(ws: string, message: string, identity: CommitIdentity, defaultBranch: string | null): Promise<string> {
  const branch = await out(ws, ["symbolic-ref", "--short", "HEAD"]);
  if (!branch.startsWith(FACTORY_BRANCH_PREFIX) || isProtectedBranch(branch, defaultBranch)) {
    throw new GitError(`Refusing to commit on "${branch}": not a factory working branch`, [], "");
  }
  const dir = mkdtempSync(join(tmpdir(), "sf-commit-"));
  const msgFile = join(dir, "MSG");
  writeFileSync(msgFile, message.endsWith("\n") ? message : `${message}\n`);
  try {
    await git(ws, ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit", "-q", "-F", msgFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out(ws, ["rev-parse", "HEAD"]);
}

export async function revParse(ws: string, ref: string): Promise<string | null> {
  const r = await git(ws, ["rev-parse", "--verify", "-q", ref], { allowFailure: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

// ── Unit snapshots (BLUEPRINT §8.2) ──────────────────────────────────────────
// A snapshot is a commit object on a private ref (refs/factory/<runId>/<label>) built from the current
// working tree. The working branch and HEAD never move, so snapshots are invisible to the user's history
// and cost nothing to discard, but each unit's change can be rolled back or (P4) turned into a commit.

export const SNAPSHOT_REF_PREFIX = "refs/factory/";

export interface Snapshot {
  label: string;
  ref: string;
  commit: string;
  tree: string;
}

function assertLabel(s: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)) throw new GitError(`Invalid snapshot label "${s}"`, [], "");
}

/** Record the working tree (tracked + untracked, respecting .gitignore) as a snapshot. */
export async function snapshotWorkspace(ws: string, runId: string, label: string, parent: string, identity: CommitIdentity): Promise<Snapshot> {
  assertLabel(runId);
  assertLabel(label);
  await git(ws, ["add", "-A"]);
  const tree = await out(ws, ["write-tree"]);
  const env = ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`];
  const commit = await out(ws, [...env, "commit-tree", tree, "-p", parent, "-m", `factory snapshot ${runId}/${label}`]);
  const ref = `${SNAPSHOT_REF_PREFIX}${runId}/${label}`;
  await git(ws, ["update-ref", ref, commit]);
  await git(ws, ["reset", "-q"]); // unstage; the working tree is untouched
  return { label, ref, commit, tree };
}

/** Make the working tree exactly match a snapshot (or any commit): edits reverted, new files removed. */
export async function restoreWorkspace(ws: string, commitish: string): Promise<void> {
  const branch = await out(ws, ["symbolic-ref", "--short", "HEAD"]);
  if (!branch.startsWith(FACTORY_BRANCH_PREFIX)) throw new GitError(`Refusing to restore on non-factory branch "${branch}"`, [], "");
  await git(ws, ["add", "-A"]); // so files created since the snapshot are known to the index and get removed
  await git(ws, ["read-tree", "-u", "--reset", commitish]);
  await git(ws, ["reset", "-q"]);
}

/** Files that differ between two commits/snapshots. */
export async function changedBetween(ws: string, a: string, b: string): Promise<ChangedFile[]> {
  const names = (await git(ws, ["diff", "--name-status", "-z", "--no-renames", a, b])).stdout.split("\0").filter(Boolean);
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i]!, path: names[i + 1]!.replace(/\\/g, "/") });
  return files;
}

/** Unified diff between two commits/snapshots. */
export async function diffBetween(ws: string, a: string, b: string): Promise<string> {
  return (await git(ws, ["diff", "--no-color", "--no-ext-diff", a, b])).stdout;
}

/** Discard all uncommitted work in the factory's own clone (used to roll back a failed attempt). */
export async function resetWorkspace(ws: string): Promise<void> {
  const branch = await out(ws, ["symbolic-ref", "--short", "HEAD"]);
  if (!branch.startsWith(FACTORY_BRANCH_PREFIX)) throw new GitError(`Refusing to reset non-factory branch "${branch}"`, [], "");
  await git(ws, ["reset", "-q", "--hard", "HEAD"]);
  await git(ws, ["clean", "-q", "-fd"]); // keeps ignored files (node_modules) for speed
}
