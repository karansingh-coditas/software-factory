# AI Software Factory

Autonomous, model-efficient software factory built on the [Pi](https://github.com/earendil-works/pi) agent harness.
Design: [`BLUEPRINT.md`](BLUEPRINT.md) · Brief: [`writing-block.md`](writing-block.md)

## Status: Phase 5 — web UI & human-in-the-loop

```bash
npm run web:build                    # once (and after UI changes)
npm run factory -- serve             # → http://127.0.0.1:4317
```

- **Start runs** from a form (repository URL or local path + what should change).
- **Watch them live**: stage timeline, activity log (optionally every agent tool call), brief and assumptions, plan and per-unit results, review findings, and the diff.
- **Status reports**: every few minutes (`FACTORY_REPORT_EVERY_MIN`, default 3; `0` = only at the end) and when the run ends, the factory writes a short report. Open it from the **📋 Status** tab at the top right of the run's tabs (above the logs); the CLI prints it inline.

  ```
  # status · team agent-grid · 14:45
  task: 3 of 7 · cleaning costs
  station: test
  tests: 14 of 16 passing
  commits: 23 so far
  cost: $0.84 so far
  stuck on: nothing
  ```
  **Heartbeats:** with `FACTORY_FLOOR_URL` and `FACTORY_FLOOR_TOKEN` set, every report is also POSTed there as JSON, with `Authorization: Bearer <token>`:
  - `type`: always `heartbeat`.
  - `stage`: the run's current stage (`preflight` while idle).
  - `stages`: every stage a heartbeat can report, in pipeline order (the factory floor only accepts a stage from this list).
  - `status`: `working`, or at the end `done` (committed, pushed or cancelled), `waiting_on_human` (your approval or answers) or `blocked` (failed). While no run is active, the server (`factory serve`) sends `status: waiting_on_human` with `stage: preflight` and `now: "Software factory is idle, waiting for a project"` at startup and every `FACTORY_REPORT_EVERY_MIN` (3 when 0); the top bar shows this idle status, with a dot for whether the heartbeat arrived.
  - `now`: what the run is doing.
  - `tests`: `{passed, failed}`.
  - `human_interventions`: change requests plus answered questions.
  - `usage.by_model`: input and output tokens per model.

  In the Status tab each report shows a dot: green when its heartbeat arrived, red when it failed (hover for the reason). A failure never stops the run.

  The team is `FACTORY_TEAM` (default: the repository name). Cost needs `LLM_PRICE_INPUT` / `LLM_PRICE_OUTPUT` (USD per million tokens) unless the provider reports it. Test counts are read from the runner's summary (node:test, Jest, Vitest, Mocha, pytest, cargo, Maven/Gradle, dotnet, go test -v). "commits" counts units of work kept so far; each becomes one commit on approval.
- **Change the request while it runs** (like typing to a coding agent mid-task, or pressing Esc first):
  - *Send change*: the running agent gets your message after its current step.
  - *Interrupt & apply now*: stops the current step and restarts it with your change. Edits already made are kept, and the restarted agent is told to check them.

  Either way, at the next safe point (before each work unit, before and during review) the factory re-triages and re-plans the remaining work. That can add units, drop units, or change finished work. Reviewers check against the updated requirements, and every later agent sees all your changes. Changes are accepted until final checks and commit preparation begin; after that, use a follow-up run. API: `POST /api/runs/:id/changes {"text", "mode": "steer"|"interrupt"}`. CLI: while `factory run` is running in a terminal, type a line and press Enter (start it with `!` to interrupt).
- **Questions that don't stop the run**: in any phase (triage, explore, plan, re-plan, implement, failure diagnosis), an agent may ask you something, but only when an assumption is crucial (getting it wrong changes what gets built) or it has a real knowledge gap. The run keeps going with the agent's recommended option.
  - Answer from the *Questions* card on the run page, or in the CLI with `?Q2 <answer>`.
  - Choosing the recommendation just records it; any other answer reaches the run as a change request, so the requirements and remaining plan are updated.
  - Unanswered questions close with the recommendation when the run finishes, and are listed in the pull request.
  - Limits: `FACTORY_QUESTIONS_PER_STEP` (2) and `FACTORY_QUESTIONS_PER_RUN` (8); `0` turns asking off.
- **MCP servers**, connected the way you do in Claude Code. Open **MCP** in the sidebar to add a local command, a remote URL, or paste the `mcpServers` JSON from Claude Code or Cursor, then **Test** the connection or **Sign in** (OAuth).
  - Each server goes only to the agents you tick. The default is triage, explorer, planner, re-planner and implementer; reviewers, the failure analyst and the commit-message writer are opt-in.
  - Tools named like delete, drop or remove are never offered (editable allow/deny patterns).
  - Tokens: `${VAR}` reads `.env`; a pasted token is stored encrypted with `FACTORY_SECRET_KEY` and redacted from all output.
  - The config is the factory's own (`FACTORY_MCP_CONFIG`, default `.factory/mcp.json`); a repository can never add servers.
  - The Start-a-run page lists the connected servers.
  - CLI: `factory mcp add <name> -- <command>`, `factory mcp add <name> --url <url>`, `add-json`, `list`, `test`, `login`, `agents`, `enable`/`disable`, `remove`.
- **Decide** where the factory needs a human:
  - *Blocking questions* (only at triage, when the task cannot be done safely without an answer): pick an option (the recommended one is preselected) or write your own answer; a follow-up run starts with the answers.
  - *Escalations* — accept the change as-is (blocking findings stay recorded in the commit message), or retry with guidance.
  - *Commit plan* — edit subjects/bodies, merge commits, approve.
  - *Push* — choose one of two options, then type the name of the branch that will change to confirm:
    - **Push the factory branch** (`factory/…`), then open a pull request from it.
    - **Merge into the base branch and push it.** The base branch is the one the run started from, e.g. `main`.
      - If the base branch hasn't moved on the remote, it fast-forwards to the factory's commits.
      - If it has moved, the factory adds a merge commit, but only when git merges without conflicts. That merged result isn't re-tested; on a conflict the push is refused.
      - Only the base branch is pushed.

    CLI: `factory push <run>` or `factory push <run> --to-base`.
  - *Failures* — retry with guidance. Running runs can be cancelled (stops at the next stage boundary).
- **Archive** finished runs to keep the list focused: per run (the *Archive* button) or in bulk (*Archive N finished runs* sweeps pushed, failed, cancelled, no-change and blocked runs, never ones waiting for you). Archived runs keep all their data, stay viewable under the sidebar's *Archive* tab, and can be restored. CLI: `factory archive <run>`, `factory unarchive <run>`, `factory runs --archived`. Archiving hides; it does not free disk space.
- **Delete** archived runs to free disk space: *Delete permanently* on an archived run's page, or *Delete N archived runs* in the Archive tab. Only archived runs can be deleted, and it removes the whole run folder (workspace, diff, logs, commit plan); the audit log keeps a `run.delete` entry. CLI: `factory delete <run>` or `factory delete --all-archived` (asks you to type `delete`; `--yes` skips the prompt).
- **Private repositories** work even when this machine's git is not signed in. Put access in `.env` (see `.env.example`):
  - **HTTPS URL:** `FACTORY_GIT_TOKEN`, a GitHub or GitLab personal access token. It is sent only to the hosts in `FACTORY_GIT_TOKEN_HOSTS` (default `github.com`).
  - **SSH URL** (`git@github.com:org/repo.git`): `FACTORY_GIT_SSH_KEY`, a key without a passphrase. The factory uses only that key, never prompts, and checks host keys against `FACTORY_GIT_SSH_KNOWN_HOSTS` or, by default, its own known_hosts (trusted on first use).

  These settings apply to clone, the branch picker, push and pull requests. Secrets never enter remote URLs, `.git/config` or logs. A token stored with `factory credentials add` takes precedence for its URLs.
- **The repository's own `.env`.** A clone never has the repository's `.env`, since `.env` files aren't committed.
  - **Saving it:** on the *Start a run* page, under *Repository .env*, or with `factory env set <repo> --file path/to/.env`. You save it once per repository.
  - **Storage:** encrypted with `FACTORY_SECRET_KEY`. The SSH and HTTPS URLs of a repository share one entry.
  - **Use:** each run writes it to the workspace as `.env`, before installs, builds and tests.
  - **Fallback:** without a saved `.env`, a committed `.env.example` (or `.env.sample` / `.env.template`) is copied instead. A committed `.env` is left as it is.
  - **Safety:** the file is listed in `.git/info/exclude`, so it never enters a diff, commit or push. Agents can't read `.env` files at any depth; they see names in `.env.example` and the code. Values are hidden from logs and tool output.
  - **Other commands:** `factory env list`, `factory env show <repo>` (names only), `factory env remove <repo>`.
- **Local-only security** until Phase 6: the server listens on 127.0.0.1, rejects foreign `Host` headers (DNS rebinding), and every API call needs a per-process session token that is injected into the page.

Developing the UI without an LLM: `npm run web:demo` starts the server with a scripted model and runs in every state; `tsx apps/server/dev/ui-journey.ts <demo-home> <out-dir>` drives the full journey in headless Chrome and screenshots each step. `npm run web:dev` serves the UI with hot reload against a running `factory serve`.

## Phase 4 — commits, approval, guarded push

The full journey from the brief now works from the CLI:

```bash
npm run factory -- run --repo <url|path> --task "..."     # ends "Ready — review the commit plan"
npm run factory -- commits <run>                          # show the plan
npm run factory -- commits <run> set C2 --subject "feat(orders): add cancel endpoint"
npm run factory -- commits <run> merge C1                 # merge C1 into C2
npm run factory -- approve <run>                          # create the commits on the factory branch
npm run factory -- push <run>                             # type the branch name to confirm
npm run factory -- runs                                   # list runs and their status
```

- **Commit plan from snapshots** — every unit of work is its own commit, in every tier: the scaffold, each work unit, and each review-correction round (R1, R2, …). Nothing is merged automatically; you can still merge adjacent commits before approving. Commits are created only when you approve.
- **Exact composition** — each commit's tree is built from snapshot blobs with a private index (no patch replay). The last commit's tree must equal the reviewed tree, or nothing is committed.
- **Commit Composer agent** writes messages in the repository's style (Conventional Commits detected from history), with a deterministic fallback. Accepted review findings are recorded in the last commit's body.
- **Editable plan** — change subjects/bodies, merge adjacent commits. Reordering is refused (later units may depend on earlier ones).
- **Guarded push** — your confirmation becomes a single-use, 15-minute approval token (only its hash is stored). The pre-push guard then requires: a valid token; a `factory/` branch that is not the default or protected; the remote URL unchanged since clone; exactly the commits this run created, authored by the factory, ending in the reviewed tree; and no different branch of the same name on the remote. One branch, explicit refspec, never force; your own pre-push hooks still run.
  - *Merge into the base branch* (`--to-base`) runs the same checks. The approval only covers that target.
  - The factory fetches the remote base branch and pushes one commit to it: the factory's head (fast-forward), or a merge commit built without touching the workspace.
  - Because the push is never forced, the remote rejects it if the base branch moved again in the meantime. Remote branch protection still applies.
- Run state persists in `.factory/runs/<id>/state.json`, so approval and push can happen later, from another shell.

## Phase 3 — planning, work units, review & correction

```
TRIAGE → tier (max of agent + deterministic floor) → [EXPLORE] → PLAN (moderate and up) →
  for each unit: context pack → IMPLEMENT → VALIDATE ─fail→ DIAGNOSE → FIX (≤3 attempts) → SNAPSHOT
  → REVIEW (per concern) ⇄ CORRECT (≤2 rounds) → HYGIENE → COMMIT
```

- **Tiering** — Triage proposes a tier; deterministic signals (requirement count, files involved, new files, schema/API/auth keywords) set a floor. Tiers: **Trivial** (boilerplate, copy changes, minor config), **Routine** (well-defined tasks using existing patterns), **Moderate** (multi-file changes needing new logic or tests), **Complex** (cross-system integration, data migrations, tricky debugging), **Architectural** (high-risk system design, scaling bottlenecks, major refactors; split into milestones that need approval). Trivial and routine tasks skip planning (one unit, no LLM call).
- **Planner** — splits moderate, complex and architectural tasks into ordered work units with target files, dependencies and acceptance criteria. Plans are validated (unique ids, backward-only dependencies, existing targets, every requirement assigned, unit cap per tier); the agent must fix structural problems.
- **Units** — each unit gets its own context pack (its targets + files earlier units touched) and knows what earlier units did. Passing units are snapshotted on private refs (`refs/factory/<run>/U1…`) without moving the branch; a unit that fails beyond budget is rolled back to the last good snapshot and the run **escalates**.
- **Failure Analyst** — before each fix attempt, turns raw test output into precise fix tasks.
- **Reviewers** — read-only, one concern each (requirements with per-requirement coverage, correctness, conventions, tests; one combined pass for trivial and routine tasks). Blocking/major findings without a valid file reference are downgraded; uncovered requirements always become blocking findings.
- **Correction** — blocking/major findings go to a fixer, then checks and re-review. A correction that breaks checks is rolled back. Blocking findings after the last round → escalate (nothing committed); remaining major findings are committed and recorded in the commit message.
- Workspaces are cloned with `core.autocrlf=false`, so snapshots and diffs are byte-exact on every OS.

```bash
npm run factory -- eval --task shop-cancel-order               # full pipeline
npm run factory -- eval --task shop-cancel-order --review off  # A/B: what review adds
```

## Phase 2 — repository intelligence & context packs

P2 added, on top of the Phase 1 pipeline below:

- **Symbol index** — tree-sitter (VS Code's WASM bundle) extracts definitions, imports and references for JS/TS/TSX, Python, Go, Rust and Java, cached by content hash in `.factory/cache/symbols`.
- **Dependency graph** — import resolution plus symbol references (including methods of factory-returned objects, so dependency-injected calls link up).
- **Retrieval** — BM25 over code tokens (identifiers split and stemmed: `couponDiscount` ↔ "coupon", `notifier` ↔ "notification"), expanded one hop along the graph to pull in helpers and callers without letting wiring hubs dominate.
- **Conventions** — detected deterministically (module system, import style, quotes, semicolons, indentation, test framework and layout, naming, formatters) and given to every agent.
- **Explorer agent** — when the source is larger than the context budget, a read-only agent names the files to change before implementation; its answer is validated (paths must exist) and seeds the context. On repos that fit the budget it is skipped (it only added cost there: +34% tokens, no pass-rate gain).
- **Context pack v2** — budgeted: conventions, then target/ranked files (large files cut to the relevant definitions), then a "file → signatures" map of the rest.

Measure it:

```bash
npm run factory -- eval --retrieval              # deterministic: keyword vs map recall of gold files
npm run factory -- eval --task shop-vip-rate --context p1   # A/B: P1 keyword context, no Explorer
npm run factory -- eval --task shop-vip-rate                # P2 (default)
```

## Phase 1 — headless happy path + eval harness

```bash
npm run factory -- run --repo <git-url-or-path> --task "Fix the off-by-one in pagination"
```

clones the repository into `.factory/runs/<runId>/workspace`, then:

1. **Analyze** — detects the stack and its install/build/typecheck/lint/test commands, installs dependencies (different project dirs in parallel, reusing your own npm/uv/pip caches). No checks run on the unchanged code at this stage; new empty-repository scaffolds are the exception and run all checks upfront.
2. **Triage** — an agent turns the request into a typed brief (requirements, assumptions, tier, blocking questions). Blocking questions stop the run (`needs_input`).
3. **Branch** — creates `factory/<type>-<slug>-<id>`. The default branch is never touched.
4. **Implement** — an agent edits the code with the relevant files pre-loaded, and can run the repo's checks via `run_check` (named checks only, no arbitrary shell).
5. **Validate** — reruns the checks; a failing check is re-run once on the original code (via `git stash`) and only counts against the change if it passed there (results cached per run, logged as `logs/baseline-<id>.log`). Files a check modifies that were clean before are treated as tooling output and kept out of the change; files the change touches that a check rewrites (formatters) are kept as rewritten, with a warning. New failures go back to the agent (up to 2 fix attempts).
6. **Hygiene** — blocks diffs containing credentials or conflict markers.
7. **Commit** — (P1) one local commit on the factory branch; since P4, a commit plan awaiting approval, and a push only after explicit confirmation.

Every run leaves an audit trail: `events.jsonl`, typed artifacts (brief, baseline, validation, patch), command logs, and every Pi session.

| Package | What it does |
|---|---|
| `packages/config` | `.env` → config (without touching `process.env`), Pi `models.json`/`settings.json` generation, endpoint quirk presets. |
| `packages/core` | Typed contracts between stages (TypeBox). |
| `packages/pi-runtime` | `invokeAgent()`: fresh, locked-down Pi session → schema-validated result. Guard extension, secret redaction, error classification, rate-limit retry. |
| `packages/git` | Clone, inspect, branch, stage/diff, local commit. Refuses protected branches. No push. |
| `packages/repo-intel` | Inventory, stack detection, command discovery; symbol index, dependency graph, BM25, repo map, conventions. |
| `packages/validation` | Runs checks with a scrubbed environment and timeouts, lazy baseline comparison, diff hygiene. |
| `packages/agents` | Triage, Explorer, Planner, Implementer, Failure Analyst and Reviewer specs/prompts; plan validation; finding normalisation; context packs; `run_check` tool. |
| `packages/orchestrator` | The run pipeline: tiering, unit loop with snapshots/rollback, review ⇄ correction loop. |
| `apps/cli` | `run`, `serve`, `runs`, `commits`, `approve`, `push`, `eval`, `config:generate`, `models:qualify`. |
| `apps/server` | HTTP API + Server-Sent Events, run manager (concurrency cap, cancellation), local-only security. |
| `apps/web` | React UI: runs, live progress, questions, escalations, commit editor, push approval. |
| `eval/` | Fixture repos + tasks graded by hidden tests (with gold files for context recall); retrieval benchmark. |

## Quick start

Requires Node ≥ 22.19 and git.

```bash
npm install
cp .env.example .env                                   # fill in your endpoint
npm run factory -- models:qualify --trials 3           # is this model good enough?
npm run factory -- run --repo https://github.com/you/repo.git --task "..."
npm run factory -- eval                                # 8 graded tasks on fixture repos
```

Per-project tool directories (Python venvs, JVM/.NET caches) persist under `.factory/envs/<key>/` (`<FACTORY_HOME>/envs`), locked per run (a concurrent run on the same project gets its own per-run dir) and pruned at run start when unused for 60 days.

The factory runs the repository's own install/build/test scripts, as a CI runner would. Scripts run on the host by default
(`FACTORY_SANDBOX=host`, hardened environment), so only run it on repositories you trust; Docker/Podman containers are opt-in via `FACTORY_SANDBOX=auto|container`.

## Development

```bash
npm test            # vitest (includes end-to-end runs against a scripted mock LLM)
npm run typecheck
npm run factory -- eval --check-oracles   # every hidden test must fail on its untouched fixture
```
