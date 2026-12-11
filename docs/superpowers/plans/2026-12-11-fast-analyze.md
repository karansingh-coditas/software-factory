# Fast Analyze Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut the analyze phase from ~15 min to ~1-2 min on repeat runs: host by default, persistent per-project environments, the user's own download caches, parallel installs, and checks on the original code only when a check fails.

**Architecture:** A new `envs.ts` maps each run source to a persistent tool dir under `<FACTORY_HOME>/envs/` (venvs + JVM/.NET caches), locked per run and pruned after 60 days. A new `baseline.ts` replaces the eager pre-change check run with a lazy, cached `Baseline` that runs one check on the base commit (via `git stash`) only when that check fails after the change. Tooling-generated files are detected by diffing the working tree around every check run.

**Tech Stack:** TypeScript (Node 22, ESM, `tsx`), vitest, git CLI via `@factory/git`.

**Spec:** `docs/superpowers/specs/2026-12-11-fast-analyze-design.md`

## Global Constraints

- Default `FACTORY_SANDBOX` is `host`; `auto` and `container` keep working, opt-in only.
- Env layout: `<FACTORY_HOME>/envs/<projectKey>/`; prune age: **60 days**.
- Never prune or modify the user's own npm/uv/pip caches.
- A run must never blame itself for a failure that already exists on the base commit.
- npm installs: `npm ci --prefer-offline --no-audit --no-fund` (with lockfile), `npm install --prefer-offline --no-audit --no-fund` (without).
- Commit messages: about 2 lines, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Verify with `npm run -s typecheck` and `npx vitest run <file>`; the full suite is `npm test`.

## Review Focus

1. **A check that rewrites tracked files** (orderAuto-style stamps, `eval/repos/churn-node`): it must never enter the diff or commit, even though no upfront check run reveals it any more. Pinned by the existing churn-node test (Task 6).
2. **Stash round-trip on the base commit** with untracked new files and tooling output present: after `withBaseTree`, the working tree must be byte-identical to before. Pinned in Task 5.
3. **Two runs on the same project at once**: the second must not sync the same venv; it falls back to a per-run env and says so. Pinned in Task 3.
4. **Stale lock left by a crashed run** (dead pid): the next run takes the env over instead of falling back forever. Pinned in Task 3.
5. **A run that stops before validation** (needs_input at triage): it must not retract `baseline:*` lessons it never measured. Pinned in Task 5.

---

### Task 1: Host is the default sandbox

**Files:**
- Modify: `packages/config/src/env.ts:75` (default `"auto"` → `"host"`), doc comment at `:33-34`
- Modify: `.env.example:40-43` (document `host` as default; `auto`/`container` as opt-in, "deprecated: slow on Windows")
- Modify: `apps/web/src/App.tsx` `SandboxNotice` host copy: "Repository scripts run on this machine as you (hardened environment). Container isolation is off (FACTORY_SANDBOX=host)." — keep the trust checkbox for remote repos.
- Modify: `README.md` sandbox section, one line on the new default
- Test: `packages/validation/test/sandbox.test.ts:104`

- [ ] **Step 1:** Change the expectation at `sandbox.test.ts:104` to `sandbox: "host"`.
- [ ] **Step 2:** Run `npx vitest run packages/validation/test/sandbox.test.ts` → FAIL (`auto` ≠ `host`).
- [ ] **Step 3:** Change the default in `env.ts`, and the docs/copy listed above.
- [ ] **Step 4:** Run the same test → PASS. Run `npx vitest run apps/cli/test/redteam.test.ts` → PASS (it sets `FACTORY_SANDBOX` explicitly).
- [ ] **Step 5:** Commit `feat: make host the default sandbox; containers are opt-in`.

### Task 2: Use the user's own download caches; offline-first npm

**Files:**
- Modify: `packages/validation/src/sandbox.ts` `hardenedHostEnv` (`:70-91`)
- Modify: `packages/repo-intel/src/index.ts:158-159` (npm install commands)
- Test: `packages/validation/test/sandbox.test.ts`, `packages/repo-intel/test/projects.test.ts:41`

**Interfaces:**
- Produces: `hardenedHostEnv(...)` now also returns `npm_config_cache`, `UV_CACHE_DIR`, `PIP_CACHE_DIR`.

- [ ] **Step 1: Write the failing tests**
  - `sandbox.test.ts`: `it("keeps the user's own package caches under a throwaway HOME")`: call `hardenedHostEnv(home, cfg, base)` with a fake `base`. On win32, `base = { LOCALAPPDATA: "C:\\L", USERPROFILE: "C:\\U" }`, and expect `npm_config_cache === join("C:\\L","npm-cache")`, `UV_CACHE_DIR === join("C:\\L","uv","cache")`, `PIP_CACHE_DIR === join("C:\\L","pip","Cache")`. Elsewhere, `base = { HOME: "/u" }`, and expect `/u/.npm`, `/u/.cache/uv`, `/u/.cache/pip` (`XDG_CACHE_HOME` wins when set). Explicit `base.npm_config_cache` / `UV_CACHE_DIR` / `PIP_CACHE_DIR` values pass through unchanged.
  - `projects.test.ts:41`: expect `command: "npm ci --prefer-offline --no-audit --no-fund"`.
- [ ] **Step 2:** Run both test files → FAIL.
- [ ] **Step 3:** Implement. Add the three keys in `hardenedHostEnv`, computed from `base` (pattern of `defaultUvPythonDir`). Append ` --prefer-offline --no-audit --no-fund` to the npm `ci`/`install` commands only (not pnpm/yarn/bun).
- [ ] **Step 4:** Run both test files → PASS. Run `npx vitest run packages/repo-intel` → PASS (fix any other literal `"npm ci"` expectations).
- [ ] **Step 5:** Commit `perf: reuse the user's npm/uv/pip caches; install npm deps offline-first`.

### Task 3: Persistent per-project environments with locking and 60-day pruning

**Files:**
- Create: `packages/orchestrator/src/envs.ts` (+ `export * from "./envs.ts"` in `run.ts` next to the other re-exports)
- Modify: `packages/orchestrator/src/sandboxing.ts` (`chooseSandbox` gains `hostToolDir?: string`, used instead of `join(runDir,"tools")` at `:62`)
- Modify: `packages/orchestrator/src/run.ts` (`runTask` and PREPARE)
- Modify: `packages/orchestrator/src/context.ts` (`RunContext.projectEnv?: ProjectEnv`)
- Test: `packages/orchestrator/test/envs.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const ENV_MAX_AGE_DAYS = 60;
  /** "<name>-<8 hex>" — name: last path/URL segment without .git, [^\w.-]→"_", ≤40 chars; hex: sha1 of the normalized source. */
  export function projectKey(source: string): string;
  export interface ProjectEnv { dir: string; shared: boolean; release(): void }
  /** Locks <home>/envs/<key>/ for this run (shared:true), or returns fallbackDir (shared:false) when another live run holds it. */
  export function acquireProjectEnv(homeDir: string, source: string, runId: string, fallbackDir: string): ProjectEnv;
  /** Deletes unlocked envs whose lastUsedAt (meta.json; else dir mtime) is older than maxAgeDays. Returns removed keys. */
  export function pruneProjectEnvs(homeDir: string, opts?: { maxAgeDays?: number; now?: number }): string[];
  ```
- Normalization for `projectKey`: strip `file://`; for local paths, `path.resolve`, `\`→`/`, lowercase on win32, no trailing `/`. For URLs, drop `user:pass@`, lowercase the host, drop trailing `/` and `.git`.
- Files: `envs/<key>/meta.json` = `{ source, lastUsedAt }` (updated on acquire); `envs/<key>/.lock` = `{ runId, pid, at }`, created with `openSync(path, "wx")`. A lock is stale when `process.kill(pid, 0)` throws or `at` is more than 6 h old; a stale lock is replaced.

- [ ] **Step 1: Write the failing tests** in `envs.test.ts` (temp `homeDir` per test):
  - `projectKey`: the same local path with different case/slashes on win32 gives the same key; `https://u:tok@GitHub.com/a/orderAuto.git` and `https://github.com/a/orderAuto` give the same key, starting `orderAuto-`; two different paths with the same basename give different keys.
  - acquire → `shared: true`, `dir === join(home,"envs",key)`, `meta.json.lastUsedAt` set. A second acquire before release → `shared: false`, `dir === fallbackDir`. After `release()`, acquire → `shared: true`.
  - stale lock: write `.lock` with `pid: 999999` → acquire → `shared: true`.
  - prune: env A with `lastUsedAt` 61 days ago, env B 59 days ago, env C 61 days ago but locked by the live `process.pid` → `pruneProjectEnvs(home)` returns `[keyA]`; B and C still exist.
- [ ] **Step 2:** Run `npx vitest run packages/orchestrator/test/envs.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `envs.ts` per the interfaces.
- [ ] **Step 4:** Wire it in:
  - `runTask`: first, `try { pruneProjectEnvs(homeDir) } catch {}`. Wrap `runPipeline` in `try/finally { ctx.projectEnv?.release() }`.
  - PREPARE, before `chooseSandbox`: `ctx.projectEnv = acquireProjectEnv(homeDir, opts.source, runId, join(runDir, "tools"))`. Pass `hostToolDir: ctx.projectEnv.dir`. After the choice, if `choice.sandbox.kind === "host"`, set `ctx.exec.toolDir = ctx.projectEnv.dir`. Otherwise (container), `release()` it and keep the per-run dir.
  - If not `shared`, emit `info`: `another run is using this project's saved environment; this run installs into its own (slower)`.
  - Container paths are unchanged.
- [ ] **Step 5:** Run `envs.test.ts` + `npx vitest run apps/cli/test/run.test.ts` → PASS. In `redteam.test.ts` the probe's HOME stays under `runDir` (unchanged: `isolatedHome` is still per run).
- [ ] **Step 6:** Commit `perf: keep each project's environment between runs; prune after 60 days`.

### Task 4: Install project dependencies in parallel

**Files:**
- Modify: `packages/orchestrator/src/run.ts:159-166` (install loop)
- Test: `apps/cli/test/run.test.ts` (monorepo test at `:339`)

- [ ] **Step 1: Write the failing test.** In the monorepo test, assert on the install events. Both `api:install` and `web:install` `info` "installing dependencies in …" events are emitted before either install's `check` event (label `install`), i.e. the installs started together. (If `mono-node` has no dependencies and so no install commands, add `it("starts installs of different projects together")` against a fixture that has two installs, such as an `eval/repos` fixture with frontend+backend, or build a tmp repo with two `package.json` files with one dependency each and a `file:` dependency to stay offline.)
- [ ] **Step 2:** Run it → FAIL (sequential: the first install's `check` comes before the second's "installing").
- [ ] **Step 3:** Group installs by `cwd`. Groups run concurrently (`Promise.all`); commands in the same group run in order. Emit the "installing dependencies" info line for every group before awaiting. Per-command logging, `check` events and the failure `warn` stay as they are.
- [ ] **Step 4:** Run it → PASS; run the whole `run.test.ts` → PASS.
- [ ] **Step 5:** Commit `perf: install frontend/backend dependencies in parallel`.

### Task 5: Lazy baseline (checks on the original code only when a check fails)

**Files:**
- Create: `packages/orchestrator/src/baseline.ts`
- Modify: `packages/orchestrator/src/context.ts` (`baseline` type, `validate`, new `fullValidationRan`)
- Modify: `packages/orchestrator/src/run.ts:175-213` (analyze), `:92-96` (`finish`)
- Modify: `packages/agents/src/tools.ts:21-67`
- Modify: `packages/orchestrator/src/review.ts:43-48`, `packages/orchestrator/src/units.ts:44-55`
- Modify: `packages/orchestrator/src/learn.ts:31`
- Test: `packages/orchestrator/test/baseline.test.ts`, `apps/cli/test/run.test.ts`, `apps/cli/test/redteam.test.ts:80`

**Interfaces:**
- Produces (baseline.ts):
  ```ts
  export interface Baseline {
    /** The check's result on the base commit; runs it at most once per run (cached promise per id). */
    resultFor(cmd: DiscoveredCommand): Promise<CommandResult>;
    /** Results known so far, for compareToBaseline and baseline.json. */
    known(): CheckRun;
    /** Ids known to fail on the base commit. */
    failures(): string[];
  }
  export function eagerBaseline(run: CheckRun): Baseline;
  export function lazyBaseline(runOnBase: (cmd: DiscoveredCommand) => Promise<CommandResult>): Baseline;
  /** Runs fn with the working tree at HEAD: `git stash push --include-untracked`; fn; `git reset --hard -q`; `git clean -fdq`; `git stash pop -q`. With no changes, it just runs fn. Restores in `finally`; if the pop fails, throws naming the stash. */
  export function withBaseTree<T>(ws: string, fn: () => Promise<T>): Promise<T>;
  ```
- Changes (`RunContext`): `baseline?: Baseline`; `fullValidationRan: boolean`.
- Changes (`createRunCheckTool` opts): remove `baseline?: CheckRun`; add `failedBeforeChange?: (cmd: DiscoveredCommand) => Promise<boolean>` (called only when the check failed now) and `wrap?: (run: () => Promise<CommandResult>) => Promise<CommandResult>` (used by Task 6; default `run()`).

- [ ] **Step 1: Write the failing unit tests** in `baseline.test.ts` (temp git repo with one committed file `a.txt`):
  - `withBaseTree`: modify `a.txt`, add untracked `new.txt`. Inside fn, read `a.txt` = committed content and `new.txt` absent; fn writes `junk.txt` and modifies `a.txt`. After it returns, `a.txt` = the modified content, `new.txt` is present, `junk.txt` is absent, and `git stash list` is empty.
  - `withBaseTree` with a clean tree calls fn once and leaves `git stash list` empty.
  - `lazyBaseline`: `resultFor` twice for the same id calls `runOnBase` once; `failures()` lists only ids whose result failed; `known().results` contains only ids that were asked for.
- [ ] **Step 2:** Run `npx vitest run packages/orchestrator/test/baseline.test.ts` → FAIL.
- [ ] **Step 3:** Implement `baseline.ts`.
- [ ] **Step 4: Wire it in context.ts.**
  - `runOnBase(cmd)` = `withBaseTree(ws, () => runCommand(cmd, { log logs/baseline-<id>.log, ...ctx.exec }))`. Emit a `check` event labelled `baseline`. If it failed, re-run once (label `baseline-retry`, the same flaky rule as the old analyze code); if it still fails, emit `warn` `${id} already fails on the original code (see logs/baseline-<id>.log): regressions in it cannot be detected`.
  - `validate`: run the checks. For each failed result, keep the existing current-code retry (flaky). For those still failing, `await ctx.baseline.resultFor(cmd)`. Verdict = `compareToBaseline(ctx.baseline.known(), run)`. Set `fullValidationRan = true` when no project was skipped (`scope !== "changed"` or nothing skipped).
- [ ] **Step 5: Wire it in run.ts.**
  - Analyze for a normal repo: `ctx.baseline = lazyBaseline(runOnBase)`, with no `ctx.check("baseline")`, no retry loop and no upfront baseline-failure warning (`:177-189`, `:204-213`). Keep `recordTooling()` after the installs.
  - Bootstrap: keep the eager full check run, `ctx.baseline = eagerBaseline(run)`, and the scaffold rules.
  - `finish`: if `ctx.baseline` is set, `result.baselineFailures = ctx.baseline.failures()` (omit when empty) and `save("baseline.json", ctx.baseline.known())`.
- [ ] **Step 6: Wire `review.ts` / `units.ts`.** Pass `failedBeforeChange: async (cmd) => !passed(await ctx.baseline!.resultFor(cmd))` instead of `baseline`. In `tools.ts`, compute `failedBeforeChange` only when `!ok`, and keep the NOTE text unchanged.
- [ ] **Step 7: learn.ts.** `categories = [...(ctx.fullValidationRan ? ["baseline"] : []), ...(ctx.profile ? ["tooling"] : [])]`.
- [ ] **Step 8: Update the integration tests.**
  - `run.test.ts:356`: expect `checks` NOT to contain any `baseline:` label, and to contain `U1-attempt0:web:test`, `final:api:test`, `final:web:test`.
  - New `it("checks the original code only for a check that fails, and does not blame the change for it")`: the fixture repo's `test` already fails on base (use `node-strings` with a task whose implementer edits nothing related, plus a pre-broken test committed in a tmp copy). Expect a `check` event labelled `baseline` for `test` only, `r.baselineFailures` = `["test"]`, status not `validation_failed`, and a `warn` matching `/already fails on the original code/`.
  - New `it("keeps baseline lessons when a run stops before validating")`: a run that ends `needs_input` at triage on a repo with a stored `baseline:test` lesson leaves that lesson in place.
  - `redteam.test.ts:80`: read the probe from `logs/final-test.log`.
- [ ] **Step 9:** Run `npm run -s typecheck`, then `npx vitest run packages/orchestrator packages/agents apps/cli/test/run.test.ts apps/cli/test/redteam.test.ts` → PASS.
- [ ] **Step 10:** Commit `perf: check the original code only when a check fails (lazy baseline)`.

### Task 6: Detect files that checks rewrite, at every check run

**Files:**
- Modify: `packages/orchestrator/src/context.ts` (`check`, new `withToolingDetection`)
- Modify: `packages/orchestrator/src/review.ts`, `packages/orchestrator/src/units.ts` (pass `wrap: ctx.withToolingDetection`)
- Test: `apps/cli/test/run.test.ts:365` (churn-node; must pass unchanged)

**Interfaces:**
- Produces: `RunContext.withToolingDetection<T>(fn: () => Promise<T>): Promise<T>`. It snapshots `{path → blob hash | "deleted"}` for `changedPaths(ws)` (hashes via one `git hash-object -- <paths>` call), runs fn, snapshots again, and adds every path whose entry differs or is new to `toolingPaths`. When paths were added, it emits the existing message `installs/checks modify N file(s) on their own (…); they are kept out of the change`, then calls `cleanTooling()`.

- [ ] **Step 1:** Run `npx vitest run apps/cli/test/run.test.ts -t "keeps files that installs/checks rewrite"` → FAIL after Task 5 (the stamp is written by the test check, not by the install). If it already passes, add `expect(r.filesChanged…)` assertions until it is red.
- [ ] **Step 2:** Implement `withToolingDetection`. Wrap the `runChecks` call in `ctx.check`, and pass `wrap` to both `createRunCheckTool` calls. Base-commit runs need no wrapping: `withBaseTree` already resets whatever they write.
- [ ] **Step 3:** Run that test → PASS; then the full `npm test` → PASS.
- [ ] **Step 4:** Commit `fix: keep files rewritten by checks out of the change without an upfront check run`.

### Task 7: Docs

**Files:** `README.md` (run stages: no upfront checks; envs under `.factory/envs`, 60-day pruning; parallel installs), `.env.example` (nothing new beyond Task 1).

- [ ] **Step 1:** Update the README sections that describe ANALYZE and the baseline (grep `baseline`).
- [ ] **Step 2:** Commit `docs: describe saved project environments and on-demand baseline checks`.
