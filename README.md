# AI Software Factory

Autonomous, model-efficient software factory built on the [Pi](https://github.com/earendil-works/pi) agent harness.
Design: [`BLUEPRINT.md`](BLUEPRINT.md) · Brief: [`writing-block.md`](writing-block.md)

## Status: Phase 1 — headless happy path + eval harness

```bash
npm run factory -- run --repo <git-url-or-path> --task "Fix the off-by-one in pagination"
```

clones the repository into `.factory/runs/<runId>/workspace`, then:

1. **Analyze** — detects the stack and its install/build/typecheck/lint/test commands, installs dependencies, records a **baseline** of which checks pass before any change.
2. **Triage** — an agent turns the request into a typed brief (requirements, assumptions, tier, blocking questions). Blocking questions stop the run (`needs_input`).
3. **Branch** — creates `factory/<type>-<slug>-<id>`. The default branch is never touched.
4. **Implement** — an agent edits the code with the relevant files pre-loaded, and can run the repo's checks via `run_check` (named checks only, no arbitrary shell).
5. **Validate** — reruns the checks; only checks that passed in the baseline and fail now count against the change. New failures go back to the agent (up to 2 fix attempts).
6. **Hygiene** — blocks diffs containing credentials or conflict markers.
7. **Commit** — one local commit on the factory branch. **Nothing is pushed** (push arrives in P4, behind explicit approval).

Every run leaves an audit trail: `events.jsonl`, typed artifacts (brief, baseline, validation, patch), command logs, and every Pi session.

| Package | What it does |
|---|---|
| `packages/config` | `.env` → config (without touching `process.env`), Pi `models.json`/`settings.json` generation, endpoint quirk presets. |
| `packages/core` | Typed contracts between stages (TypeBox). |
| `packages/pi-runtime` | `invokeAgent()`: fresh, locked-down Pi session → schema-validated result. Guard extension, secret redaction, error classification, rate-limit retry. |
| `packages/git` | Clone, inspect, branch, stage/diff, local commit. Refuses protected branches. No push. |
| `packages/repo-intel` | Inventory, stack detection, command discovery (Node, Python, Go, Rust, Java, Makefile). |
| `packages/validation` | Runs checks with a scrubbed environment and timeouts, baseline comparison, diff hygiene. |
| `packages/agents` | Triage and Implementer specs/prompts, keyword context selection, `run_check` tool. |
| `packages/orchestrator` | The run pipeline. |
| `apps/cli` | `run`, `eval`, `config:generate`, `models:qualify`. |
| `eval/` | Fixture repos + tasks graded by hidden tests. |

## Quick start

Requires Node ≥ 22.19 and git.

```bash
npm install
cp .env.example .env                                   # fill in your endpoint
npm run factory -- models:qualify --trials 3           # is this model good enough?
npm run factory -- run --repo https://github.com/you/repo.git --task "..."
npm run factory -- eval                                # 8 graded tasks on fixture repos
```

The factory runs the repository's own install/build/test scripts, as a CI runner would. Until per-run
containers land (P6), only run it on repositories you trust.

## Development

```bash
npm test            # vitest (includes end-to-end runs against a scripted mock LLM)
npm run typecheck
npm run factory -- eval --check-oracles   # every hidden test must fail on its untouched fixture
```
