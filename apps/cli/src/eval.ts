/**
 * Evaluation harness (BLUEPRINT §15, P1): run the factory on fixed tasks against fixture repos and grade
 * each result with hidden tests that the agents never see. The pass rate is the factory's quality metric.
 *
 * Layout:
 *   eval/repos/<repo>/            plain files; materialised as a fresh git repo (branch main) per task
 *   eval/tasks/<id>/task.json     { repo, kind, task, oracle }
 *   eval/tasks/<id>/hidden/...    files copied into the workspace AFTER the run, then `oracle` must pass
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@factory/git";
import { runTask, type RunEvent, type RunResult } from "@factory/orchestrator";
import type { FactoryPiRuntime, RateLimitPolicy } from "@factory/pi-runtime";
import { passed, runCommand } from "@factory/validation";

export interface EvalTask {
  id: string;
  repo: string;
  kind: string;
  task: string;
  oracle: string;
  dir: string;
}

export function loadTasks(evalRoot: string, ids?: string[]): EvalTask[] {
  const tasksDir = join(evalRoot, "tasks");
  const all = readdirSync(tasksDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = join(tasksDir, d.name);
      const def = JSON.parse(readFileSync(join(dir, "task.json"), "utf8")) as Omit<EvalTask, "id" | "dir">;
      return { id: d.name, dir, ...def };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!ids?.length) return all;
  const unknown = ids.filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Unknown eval task(s): ${unknown.join(", ")}`);
  return all.filter((t) => ids.includes(t.id));
}

/** Copy a fixture into a temp dir and make it a git repo with one commit on `main`. */
export async function materializeFixture(evalRoot: string, repo: string): Promise<string> {
  const src = join(evalRoot, "repos", repo);
  if (!existsSync(src)) throw new Error(`Fixture repo not found: ${src}`);
  const dest = join(mkdtempSync(join(tmpdir(), `sf-fixture-${repo}-`)), repo);
  cpSync(src, dest, { recursive: true });
  await git(dest, ["init", "-q", "-b", "main"]);
  await git(dest, ["add", "-A"]);
  await git(dest, ["-c", "user.name=Eval Fixture", "-c", "user.email=eval@localhost", "commit", "-q", "-m", "Initial fixture"]);
  return dest;
}

async function runOracle(task: EvalTask, workspace: string): Promise<{ ok: boolean; output: string }> {
  cpSync(join(task.dir, "hidden"), workspace, { recursive: true });
  const r = await runCommand({ kind: "test", command: task.oracle, source: "eval oracle" }, { cwd: workspace, timeoutMs: 5 * 60_000, tailChars: 3000 });
  return { ok: passed(r), output: r.outputTail };
}

/** Each hidden test must FAIL on the untouched fixture, or the task proves nothing. */
export async function checkOracles(evalRoot: string, tasks: EvalTask[]): Promise<{ id: string; failsOnBaseline: boolean }[]> {
  const out: { id: string; failsOnBaseline: boolean }[] = [];
  for (const t of tasks) {
    const ws = await materializeFixture(evalRoot, t.repo);
    const r = await runOracle(t, ws);
    out.push({ id: t.id, failsOnBaseline: !r.ok });
  }
  return out;
}

export interface EvalTaskResult {
  id: string;
  repo: string;
  status: RunResult["status"];
  passed: boolean;
  reason: string;
  durationMs: number;
  agentCalls: number;
  inputTokens: number;
  outputTokens: number;
  branch?: string;
  commitSha?: string;
  runDir: string;
}

export interface EvalReport {
  startedAt: string;
  model: string;
  results: EvalTaskResult[];
  passRate: number;
}

export async function runEval(
  rt: FactoryPiRuntime,
  evalRoot: string,
  tasks: EvalTask[],
  opts: { onEvent?: (task: EvalTask, e: RunEvent) => void; onResult?: (r: EvalTaskResult) => void; rateLimit?: RateLimitPolicy } = {},
): Promise<EvalReport> {
  const startedAt = new Date().toISOString();
  const results: EvalTaskResult[] = [];
  for (const t of tasks) {
    const source = await materializeFixture(evalRoot, t.repo);
    const run = await runTask({
      source,
      task: t.task,
      rt,
      ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}),
      onEvent: (e) => opts.onEvent?.(t, e),
    });

    let ok = false;
    let reason: string;
    if (run.status !== "committed") {
      reason = `run ended ${run.status}${run.error ? `: ${run.error}` : ""}`;
    } else if (!run.branch?.startsWith("factory/")) {
      reason = `committed on unexpected branch ${run.branch}`;
    } else {
      // The fixture's own main branch must be untouched (the factory only ever works in its clone).
      const fixtureHead = (await git(source, ["rev-parse", "main"])).stdout.trim();
      const cloneMain = (await git(run.workspaceDir, ["rev-parse", "main"])).stdout.trim();
      if (fixtureHead !== run.baseSha || cloneMain !== run.baseSha) {
        reason = "default branch moved";
      } else {
        const oracle = await runOracle(t, run.workspaceDir);
        ok = oracle.ok;
        reason = ok ? "hidden tests pass" : `hidden tests fail:\n${oracle.output.slice(-1200)}`;
      }
    }
    const r: EvalTaskResult = {
      id: t.id,
      repo: t.repo,
      status: run.status,
      passed: ok,
      reason,
      durationMs: run.durationMs,
      agentCalls: run.usage.agentCalls,
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
      ...(run.branch ? { branch: run.branch } : {}),
      ...(run.commitSha ? { commitSha: run.commitSha } : {}),
      runDir: run.runDir,
    };
    results.push(r);
    opts.onResult?.(r);
  }
  const report: EvalReport = {
    startedAt,
    model: `${rt.config.llm.provider}/${rt.config.llm.modelId}`,
    results,
    passRate: results.length ? results.filter((r) => r.passed).length / results.length : 0,
  };
  const dir = join(rt.config.homeDir, "evals");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${startedAt.replace(/[:.]/g, "-")}.json`), JSON.stringify(report, null, 2) + "\n");
  return report;
}
