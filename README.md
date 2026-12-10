# AI Software Factory

Autonomous, model-efficient software factory built on the [Pi](https://github.com/earendil-works/pi) agent harness.
Design: [`BLUEPRINT.md`](BLUEPRINT.md) · Brief: [`writing-block.md`](writing-block.md)

## Status: Phase 2 — repository intelligence & context packs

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
| `packages/repo-intel` | Inventory, stack detection, command discovery; symbol index, dependency graph, BM25, repo map, conventions. |
| `packages/validation` | Runs checks with a scrubbed environment and timeouts, baseline comparison, diff hygiene. |
| `packages/agents` | Triage, Explorer and Implementer specs/prompts, context packs, `run_check` tool. |
| `packages/orchestrator` | The run pipeline. |
| `apps/cli` | `run`, `eval`, `config:generate`, `models:qualify`. |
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

The factory runs the repository's own install/build/test scripts, as a CI runner would. Until per-run
containers land (P6), only run it on repositories you trust.

## Development

```bash
npm test            # vitest (includes end-to-end runs against a scripted mock LLM)
npm run typecheck
npm run factory -- eval --check-oracles   # every hidden test must fail on its untouched fixture
```
