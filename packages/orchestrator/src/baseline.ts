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
const stashTop = async (ws: string) => (await git(ws, ["rev-parse", "-q", "--verify", "refs/stash"], { allowFailure: true })).stdout.trim();

/**
 * Runs fn with the working tree at HEAD: the change (tracked edits and new files) is stashed, fn runs,
 * whatever fn left behind is discarded and the change is restored. With no changes, it just runs fn.
 * Ignored files (installed dependencies) are untouched throughout.
 */
export async function withBaseTree<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const before = await stashTop(ws);
  await git(ws, [...ID, "stash", "push", "-q", "--include-untracked", "-m", "factory: change set aside for a baseline check"]);
  const stash = await stashTop(ws);
  if (!stash || stash === before) return fn(); // nothing to set aside
  try {
    return await fn();
  } finally {
    await git(ws, ["reset", "--hard", "-q"]);
    await git(ws, ["clean", "-fdq"]);
    const pop = await git(ws, [...ID, "stash", "pop", "-q"], { allowFailure: true });
    if (pop.code !== 0) {
      throw new Error(`could not restore the change after a baseline check; it is saved in git stash ${stash} (git stash pop): ${pop.stderr.trim()}`);
    }
  }
}
