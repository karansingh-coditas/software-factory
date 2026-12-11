/**
 * The baseline: each check's result on the base commit, so validation never blames the change for a
 * failure that already existed. Lazy by default — a check runs on the base commit only once it fails
 * on the changed code, and at most once per run.
 */
import { git } from "@factory/git";
import type { DiscoveredCommand } from "@factory/repo-intel";
import { passed, type CheckRun, type CommandResult } from "@factory/validation";

export interface Baseline {
  /** The check's result on the base commit; runs it at most once per run (cached promise per id). */
  resultFor(cmd: DiscoveredCommand): Promise<CommandResult>;
  /** Results known so far, for compareToBaseline and baseline.json. */
  known(): CheckRun;
  /** Ids known to fail on the base commit. */
  failures(): string[];
}

/** A baseline whose results were all measured upfront (a new project's scaffold). */
export function eagerBaseline(run: CheckRun): Baseline {
  return {
    async resultFor(cmd) {
      const r = run.results.find((x) => x.id === cmd.id);
      if (!r) throw new Error(`no baseline result for ${cmd.id}`);
      return r;
    },
    known: () => ({ results: [...run.results] }),
    failures: () => run.results.filter((r) => !passed(r)).map((r) => r.id),
  };
}

export function lazyBaseline(runOnBase: (cmd: DiscoveredCommand) => Promise<CommandResult>): Baseline {
  const pending = new Map<string, Promise<CommandResult>>();
  const done = new Map<string, CommandResult>();
  return {
    resultFor(cmd) {
      let p = pending.get(cmd.id);
      if (!p) {
        p = runOnBase(cmd).then((r) => {
          done.set(cmd.id, r);
          return r;
        });
        // A failed attempt (e.g. git trouble) is not cached: the next caller retries.
        p.catch(() => pending.delete(cmd.id));
        pending.set(cmd.id, p);
      }
      return p;
    },
    known: () => ({ results: [...done.values()] }),
    failures: () => [...done.values()].filter((r) => !passed(r)).map((r) => r.id),
  };
}

const ID = ["-c", "user.name=AI Software Factory", "-c", "user.email=factory@localhost"];

/** The git runner withBaseTree uses (injectable so tests can simulate git failures). */
export type GitRunner = typeof git;

/**
 * The change could not be brought back after a baseline check. The workspace no longer holds the change
 * (or holds only part of it), so the run must stop; the change is kept in the named stash commit.
 */
export class WorkspaceRestoreError extends Error {
  constructor(public readonly stash: string, detail: string) {
    super(`could not restore the change after a baseline check; the workspace may be incomplete. The change is saved in stash commit ${stash} (recover it with: git stash apply ${stash}): ${detail}`);
    this.name = "WorkspaceRestoreError";
  }
}

/**
 * Runs fn with the working tree at HEAD: the change (tracked edits and new files) is stashed, fn runs,
 * whatever fn left behind is discarded and the change is restored. With no changes, fn runs on the tree
 * as it is and whatever it leaves behind is discarded too. Ignored files (installed dependencies) are
 * untouched throughout. Throws WorkspaceRestoreError when the change cannot be restored.
 */
export async function withBaseTree<T>(ws: string, fn: () => Promise<T>, run: GitRunner = git): Promise<T> {
  const stashTop = async () => (await run(ws, ["rev-parse", "-q", "--verify", "refs/stash"], { allowFailure: true })).stdout.trim();
  // Discard what fn wrote. Never throws: the restore that follows must always be attempted.
  const discard = async () => {
    const problems: string[] = [];
    for (const args of [["reset", "--hard", "-q"], ["clean", "-fdq"]]) {
      try {
        const r = await run(ws, args, { allowFailure: true });
        if (r.code !== 0) problems.push(`git ${args[0]}: ${r.stderr.trim()}`);
      } catch (e) {
        problems.push(`git ${args[0]}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return problems;
  };
  const before = await stashTop();
  await run(ws, [...ID, "stash", "push", "-q", "--include-untracked", "-m", "factory: change set aside for a baseline check"]);
  const stash = await stashTop();
  if (!stash || stash === before) {
    // Nothing to set aside.
    try {
      return await fn();
    } finally {
      await discard();
    }
  }
  try {
    return await fn();
  } finally {
    const problems = await discard();
    let pop: { code: number; stderr: string };
    try {
      pop = await run(ws, [...ID, "stash", "pop", "-q"], { allowFailure: true });
    } catch (e) {
      pop = { code: -1, stderr: e instanceof Error ? e.message : String(e) };
    }
    if (pop.code !== 0) throw new WorkspaceRestoreError(stash, [pop.stderr.trim(), ...problems].filter(Boolean).join("; ") || `git stash pop exited ${pop.code}`);
  }
}
