/**
 * Git service (BLUEPRINT §11). Every call is `git` via execFile with an argument array — never a shell.
 *
 * P1 scope: clone, inspect, branch, diff, local commit. There is deliberately NO push function here yet;
 * pushing arrives in P4 behind an approval token and the pre-push guard.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export class GitError extends Error {
  constructor(message: string, public readonly args: string[], public readonly stderr: string) {
    super(message);
    this.name = "GitError";
  }
}

/** Branches the factory may never commit to, regardless of the detected default branch. */
export const PROTECTED_BRANCH_PATTERNS = [/^main$/, /^master$/, /^develop$/, /^release\//, /^HEAD$/];
export const FACTORY_BRANCH_PREFIX = "factory/";

/** A token for one clone/push. Never written anywhere: it reaches git only through the child's environment. */
export interface TokenAuth {
  username: string;
  token: string;
}

/** An SSH private key for git@host:… / ssh:// remotes, used instead of the host's ssh config and agent. */
export interface SshAuth {
  ssh: {
    keyPath: string;
    /** known_hosts file the host key is checked against. */
    knownHostsFile: string;
    /** true: the host must already be in knownHostsFile; false: trust and record its key on first use. */
    strict: boolean;
  };
}

export type GitAuth = TokenAuth | SshAuth;

export const isTokenAuth = (a: GitAuth | undefined): a is TokenAuth => !!a && "token" in a;

/** `git@host:path` or `ssh://…`: remotes reached over SSH. */
export const isSshUrl = (url: string): boolean => /^ssh:\/\//i.test(url) || /^[\w.-]+@[\w.-]+:(?!\/\/)/.test(url);

/**
 * GIT_SSH_COMMAND for a key: only that key (no agent identities, no prompts), host keys checked against
 * the given known_hosts. git runs it through a shell, so paths are quoted (and use / on Windows).
 */
export function sshCommand(auth: SshAuth["ssh"]): string {
  const q = (p: string) => `"${p.replace(/\\/g, "/")}"`;
  return [
    "ssh", "-i", q(auth.keyPath),
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "BatchMode=yes",
    "-o", `UserKnownHostsFile=${q(auth.knownHostsFile)}`,
    "-o", `StrictHostKeyChecking=${auth.strict ? "yes" : "accept-new"}`,
  ].join(" ");
}

/**
 * Config that makes git take credentials from this process's child environment only: the first empty
 * `credential.helper` clears every configured helper (no fallback to the host's stored credentials), the
 * second answers from env vars. The helper text holds variable NAMES, never the secret.
 */
export function authConfigArgs(): string[] {
  return [
    "-c", "credential.helper=",
    "-c", "credential.helper=!f() { test \"$1\" = get || exit 0; echo \"username=$FACTORY_GIT_USERNAME\"; echo \"password=$FACTORY_GIT_TOKEN\"; }; f",
  ];
}

/** `input`: text written to git's stdin (e.g. paths for `--stdin-paths`). */
export function git(cwd: string, args: string[], opts: { allowFailure?: boolean; auth?: GitAuth; input?: string; signal?: AbortSignal } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const tokenAuth = isTokenAuth(opts.auth) ? opts.auth : undefined;
  if (tokenAuth) {
    env.FACTORY_GIT_USERNAME = tokenAuth.username;
    env.FACTORY_GIT_TOKEN = tokenAuth.token;
  } else if (opts.auth && "ssh" in opts.auth) {
    // ssh does not create the folder of a first-use known_hosts file.
    if (!opts.auth.ssh.strict) mkdirSync(dirname(opts.auth.ssh.knownHostsFile), { recursive: true });
    env.GIT_SSH_COMMAND = sshCommand(opts.auth.ssh);
  }
  const fullArgs = tokenAuth ? [...authConfigArgs(), ...args] : args;
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      fullArgs,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(opts.signal ? { signal: opts.signal } : {}),
        // Never block on an interactive credential prompt. Without `auth`, whatever helper the host has applies.
        env,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
        // Defence in depth: a token must never surface in an error message or log.
        if (tokenAuth) {
          stdout = stdout.split(tokenAuth.token).join("***");
          stderr = stderr.split(tokenAuth.token).join("***");
        }
        if (err && !opts.allowFailure) {
          const msg = tokenAuth ? (err.message.split(tokenAuth.token).join("***")) : err.message;
          reject(new GitError(`git ${args[0]} failed: ${stderr.trim() || msg}`, args, stderr));
          return;
        }
        resolve({ stdout, stderr, code });
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => { /* git exited early; its exit code reports the problem */ });
      child.stdin?.end(opts.input);
    }
  });
}

const out = async (cwd: string, args: string[]) => (await git(cwd, args)).stdout.trim();

/** Reject sources that git would parse as options (argument injection via "--upload-pack=..."). */
export function assertSafeSource(source: string): void {
  if (!source || source.startsWith("-")) throw new GitError(`Refusing suspicious repository source "${source}"`, [], "");
  if (/^ext::/i.test(source)) throw new GitError("The ext:: transport is not allowed", [], "");
}

/**
 * Secrets never go in a repository URL (they would land in .git/config, logs and run files). An SSH user
 * name (ssh://git@host/…) is not a secret; a password, or any user part in an http(s) URL, is refused.
 */
export function assertNoUrlCredentials(source: string): void {
  if (/^https?:\/\/[^/]*@/i.test(source) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(source)) {
    throw new GitError("Do not put credentials in the repository URL; set FACTORY_GIT_TOKEN (or FACTORY_GIT_SSH_KEY) in .env, or store a token with `factory credentials add`.", [], "");
  }
}

export async function cloneRepo(source: string, dest: string, auth?: GitAuth, signal?: AbortSignal): Promise<void> {
  assertSafeSource(source);
  assertNoUrlCredentials(source);
  // core.autocrlf=false: the workspace holds the repository's exact bytes on every OS, so diffs, snapshots
  // and agent edits never pick up host-dependent line-ending conversions (.gitattributes still applies).
  await git(process.cwd(), ["clone", "--no-recurse-submodules", "-c", "core.autocrlf=false", "--", source, dest], { ...(auth ? { auth } : {}), ...(signal ? { signal } : {}) });
}

/** Reject branch names git would not accept (or would read as an option). */
export function assertSafeBranchName(name: string): void {
  if (!name || name.startsWith("-") || /[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|\.$/.test(name)) {
    throw new GitError(`Invalid branch name "${name}"`, [], "");
  }
}

export interface RemoteBranches {
  /** The branch the remote's HEAD points at, or null (empty repository / detached HEAD). */
  defaultBranch: string | null;
  /** Branch names, default branch first, the rest sorted. Empty for an empty repository. */
  branches: string[];
}

/** Branches of a URL or local path without cloning it (`git ls-remote`): fast, and runs none of its code. */
export async function listRemoteBranches(source: string, auth?: GitAuth): Promise<RemoteBranches> {
  assertSafeSource(source);
  assertNoUrlCredentials(source);
  const { stdout } = await git(process.cwd(), ["ls-remote", "--symref", "--", source, "HEAD", "refs/heads/*"], auth ? { auth } : {});
  let defaultBranch: string | null = null;
  const names: string[] = [];
  for (const line of stdout.split("\n")) {
    const sym = /^ref: refs\/heads\/(\S+)\s+HEAD$/.exec(line);
    if (sym) defaultBranch = sym[1]!;
    const head = /^[0-9a-f]{40,64}\s+refs\/heads\/(\S+)$/.exec(line);
    if (head) names.push(head[1]!);
  }
  if (defaultBranch && !names.includes(defaultBranch)) defaultBranch = null; // unborn HEAD
  const rest = names.filter((n) => n !== defaultBranch).sort((a, b) => a.localeCompare(b));
  return { defaultBranch, branches: defaultBranch ? [defaultBranch, ...rest] : rest };
}

/** Switch a fresh clone to `branch` (a branch of origin) so work starts from its tip. */
export async function checkoutBranch(ws: string, branch: string): Promise<void> {
  assertSafeBranchName(branch);
  const current = (await git(ws, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFailure: true })).stdout.trim();
  if (current === branch) return;
  const remote = await git(ws, ["show-ref", "--verify", "-q", `refs/remotes/origin/${branch}`], { allowFailure: true });
  if (remote.code !== 0) throw new GitError(`Branch "${branch}" does not exist in the repository`, [], "");
  await git(ws, ["switch", "-q", "--track", "-c", branch, `origin/${branch}`]);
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

/** Branch folder per task type: factory/enha/…, factory/fix/…, … */
const BRANCH_KIND: Record<string, string> = { feature: "enha", bugfix: "fix", refactor: "refactor", chore: "chore", docs: "docs", new_project: "new" };

/**
 * A crisp working-branch name: factory/<kind>/<a few words>, e.g. factory/enha/modulus-operator.
 * Uniqueness comes from createWorkingBranch (it appends -2, -3, … when the name is taken).
 */
export function factoryBranchName(taskType: string, title: string): string {
  const words = slugify(title, 60).split("-").slice(0, 4).join("-");
  return `${FACTORY_BRANCH_PREFIX}${BRANCH_KIND[taskType] ?? slugify(taskType, 10)}/${slugify(words, 30)}`;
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
export async function createWorkingBranch(ws: string, desired: string, defaultBranch: string | null, startPoint?: string): Promise<string> {
  if (!desired.startsWith(FACTORY_BRANCH_PREFIX)) throw new GitError(`Working branches must start with ${FACTORY_BRANCH_PREFIX}`, [], "");
  let name = desired;
  for (let i = 2; await branchExists(ws, name); i++) name = `${desired}-${i}`;
  if (isProtectedBranch(name, defaultBranch)) throw new GitError(`Refusing to use protected branch ${name}`, [], "");
  await git(ws, ["switch", "-c", name, ...(startPoint ? [startPoint] : [])]);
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

// ── Commit composition plumbing (BLUEPRINT §11.4) ───────────────────────────
// Commits are built from exact trees (temporary index + blobs from snapshots), never by replaying patches,
// so composition cannot fail on context mismatches and the final tree is provably the reviewed one.

export interface TreeEntry {
  mode: string;
  blob: string;
}

export async function treeOf(ws: string, commitish: string): Promise<string> {
  return out(ws, ["rev-parse", `${commitish}^{tree}`]);
}

/** Mode and blob of a path at a commit, or null if the path does not exist there. */
export async function entryAt(ws: string, commitish: string, path: string): Promise<TreeEntry | null> {
  const line = (await git(ws, ["ls-tree", "-z", commitish, "--", path])).stdout.split("\0").find(Boolean);
  if (!line) return null;
  const m = /^(\d+) blob ([0-9a-f]+)\t/.exec(line);
  return m ? { mode: m[1]!, blob: m[2]! } : null;
}

/** Build a tree: start from `base`, then set (entry) or delete (null) each path. Uses a private index file. */
export async function buildTree(ws: string, base: string, changes: Map<string, TreeEntry | null>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sf-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), GIT_TERMINAL_PROMPT: "0" };
  const run = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
      execFile("git", args, { cwd: ws, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
        err ? reject(new GitError(`git ${args[0]} failed: ${stderr.trim() || err.message}`, args, stderr)) : resolve(stdout.trim()),
      ),
    );
  try {
    await run(["read-tree", base]);
    for (const [path, entry] of changes) {
      if (entry) await run(["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.blob},${path}`]);
      else await run(["update-index", "--force-remove", "--", path]);
    }
    return await run(["write-tree"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function commitTree(ws: string, tree: string, parent: string | string[], message: string, identity: CommitIdentity): Promise<string> {
  const parents = (Array.isArray(parent) ? parent : [parent]).flatMap((p) => ["-p", p]);
  const dir = mkdtempSync(join(tmpdir(), "sf-msg-"));
  const msgFile = join(dir, "MSG");
  writeFileSync(msgFile, message.endsWith("\n") ? message : `${message}\n`);
  try {
    return await out(ws, ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit-tree", tree, ...parents, "-F", msgFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An empty repository has no commit to branch from: create a root commit with an EMPTY tree (no branch
 * points at it yet). Its tree comes from the empty index, so it works for SHA-1 and SHA-256 repositories.
 */
export async function createRootCommit(ws: string, message: string, identity: CommitIdentity): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sf-root-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
    const tree = await new Promise<string>((resolve, reject) =>
      execFile("git", ["write-tree"], { cwd: ws, env, windowsHide: true }, (err, stdout, stderr) => (err ? reject(new GitError(`git write-tree failed: ${stderr}`, ["write-tree"], stderr)) : resolve(stdout.trim()))),
    );
    const msgFile = join(dir, "MSG");
    writeFileSync(msgFile, message.endsWith("\n") ? message : `${message}\n`);
    return await out(ws, ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit-tree", tree, "-F", msgFile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Point a factory branch at `commit` and make the working tree match it. Refuses non-factory and
 * protected branches; used only after the composed tree has been verified.
 */
export async function moveFactoryBranch(ws: string, branch: string, commit: string, defaultBranch: string | null): Promise<void> {
  if (!branch.startsWith(FACTORY_BRANCH_PREFIX) || isProtectedBranch(branch, defaultBranch)) {
    throw new GitError(`Refusing to move "${branch}": not a factory working branch`, [], "");
  }
  const current = await out(ws, ["symbolic-ref", "--short", "HEAD"]);
  if (current !== branch) throw new GitError(`Expected to be on ${branch}, but HEAD is ${current}`, [], "");
  await git(ws, ["reset", "-q", "--hard", commit]);
}

export async function remoteUrl(ws: string, remote = "origin"): Promise<string | null> {
  const r = await git(ws, ["remote", "get-url", remote], { allowFailure: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Recent commit subjects on the default branch, for matching the repository's message style. */
export async function recentSubjects(ws: string, ref: string, n = 30): Promise<string[]> {
  const r = await git(ws, ["log", `-${n}`, "--no-merges", "--format=%s", ref], { allowFailure: true });
  return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

export interface CommitInfo {
  sha: string;
  tree: string;
  parents: string[];
  author: string;
  subject: string;
}

export async function commitsBetween(ws: string, base: string, head: string): Promise<CommitInfo[]> {
  const r = await out(ws, ["log", "--reverse", "--format=%H%x00%T%x00%P%x00%an <%ae>%x00%s%x1e", `${base}..${head}`]);
  return r.split("\x1e").map((s) => s.trim()).filter(Boolean).map((rec) => {
    const [sha, tree, parents, author, subject] = rec.split("\0");
    return { sha: sha!, tree: tree!, parents: parents!.split(" ").filter(Boolean), author: author!, subject: subject! };
  });
}

/** Remote branch head, or null if the branch does not exist on the remote. */
export async function remoteBranchHead(ws: string, remote: string, branch: string, auth?: GitAuth): Promise<string | null> {
  const r = await git(ws, ["ls-remote", "--heads", remote, `refs/heads/${branch}`], { allowFailure: true, ...(auth ? { auth } : {}) });
  if (r.code !== 0) throw new GitError(`Cannot reach remote ${remote}: ${r.stderr.trim()}`, [], r.stderr);
  return r.stdout.trim().split(/\s+/)[0] || null;
}

/**
 * Low-level push of exactly one branch with an explicit refspec and no force. Callers MUST run the
 * pre-push guard first (orchestrator/push.ts); this function only refuses the obviously unsafe.
 */
export async function pushBranchUnguarded(ws: string, remote: string, branch: string, defaultBranch: string | null, auth?: GitAuth): Promise<string> {
  if (!branch.startsWith(FACTORY_BRANCH_PREFIX) || isProtectedBranch(branch, defaultBranch)) {
    throw new GitError(`Refusing to push "${branch}"`, [], "");
  }
  // No --no-verify: the user's own pre-push hooks (e.g. via a global core.hooksPath) still apply.
  const r = await git(ws, ["push", "--porcelain", remote, `refs/heads/${branch}:refs/heads/${branch}`], auth ? { auth } : {});
  return `${r.stdout}${r.stderr}`.trim();
}

/**
 * Fetch a remote branch into a private ref and return its commit (null when the remote has no such
 * branch). Only that one ref is fetched; local branches are untouched.
 */
export async function fetchRemoteBranch(ws: string, remote: string, branch: string, auth?: GitAuth): Promise<string | null> {
  assertSafeBranchName(branch);
  const head = await remoteBranchHead(ws, remote, branch, auth);
  if (!head) return null;
  await git(ws, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `+refs/heads/${branch}:refs/factory-remote/${branch}`], auth ? { auth } : {});
  return out(ws, ["rev-parse", "--verify", `refs/factory-remote/${branch}^{commit}`]);
}

export async function isAncestor(ws: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await git(ws, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFailure: true })).code === 0;
}

/**
 * Merge `theirs` into `ours` as a new merge commit, without touching the working tree, index or any
 * branch (git merge-tree --write-tree). Returns null when the merge has conflicts.
 */
export async function mergeCommits(ws: string, ours: string, theirs: string, message: string, identity: CommitIdentity): Promise<{ commit: string } | { conflicts: string[] }> {
  const r = await git(ws, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs], { allowFailure: true });
  const [tree, ...rest] = r.stdout.split("\0").filter(Boolean);
  if (r.code === 1) return { conflicts: rest };
  if (r.code !== 0 || !tree) throw new GitError(`git merge-tree failed: ${r.stderr.trim()}`, ["merge-tree"], r.stderr);
  return { commit: await commitTree(ws, tree.trim(), [ours, theirs], message, identity) };
}

/**
 * Push one commit to a remote branch by explicit refspec (used to update the run's base branch, e.g.
 * main). Never forced: the remote rejects anything that is not a fast-forward of what it has.
 */
export async function pushCommitToBranch(ws: string, remote: string, commit: string, branch: string, auth?: GitAuth): Promise<string> {
  assertSafeBranchName(branch);
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new GitError(`Not a commit id: "${commit}"`, [], "");
  const r = await git(ws, ["push", "--porcelain", remote, `${commit}:refs/heads/${branch}`], auth ? { auth } : {});
  return `${r.stdout}${r.stderr}`.trim();
}
