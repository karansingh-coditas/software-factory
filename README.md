# AI Software Factory

An autonomous software factory built on the [Pi](https://github.com/earendil-works/pi) agent harness. You give it a repository and a task. It clones the repo, works out the stack, plans the work, implements and tests it, reviews its own changes, and then stops with a commit plan for you to approve. It pushes only after you confirm.

The guiding rule: **code decides what happens next, the model decides what to write.** Orchestration, retries, Git and validation are deterministic TypeScript. LLM calls are short, single-purpose Pi sessions that return schema-validated results.

Design: [`BLUEPRINT.md`](BLUEPRINT.md) · Original brief: [`writing-block.md`](writing-block.md)

---

## How a run works

```
ANALYZE → TRIAGE → [EXPLORE] → PLAN → for each unit: IMPLEMENT → VALIDATE ⇄ FIX → SNAPSHOT
        → REVIEW ⇄ CORRECT → HYGIENE → COMMIT PLAN → (your approval) → COMMIT → (your confirmation) → PUSH
```

1. **Analyze**: detects the stack and its install, build, typecheck, lint and test commands, then installs dependencies.
2. **Triage**: turns your request into a typed brief with requirements, assumptions and a tier (Trivial, Routine, Moderate, Complex or Architectural).
3. **Explore / Plan**: on larger repos, finds the files to change. On Moderate tasks and above, splits the work into ordered units.
4. **Implement & validate**: each unit is implemented, checked against a baseline of the untouched code, fixed if needed (up to 3 attempts), and snapshotted.
5. **Review & correct**: read-only reviewers each check one concern (requirements, correctness, conventions, tests). Blocking findings go back for correction.
6. **Commit plan**: one commit per unit, with messages in the repo's own style. Nothing is committed until you approve, and nothing is pushed until you confirm.

The factory never touches the default branch. Work happens on `factory/<type>-<slug>-<id>`.

---

## Requirements

- **Node.js ≥ 22.19**
- **git**
- An LLM endpoint: any OpenAI-compatible server (vLLM, llama.cpp, Ollama, TGI, OpenRouter, hosted providers), Anthropic Messages, or Google Gemini

---

## Setup

```bash
npm install
cp .env.example .env          # then fill in the values below
npm run web:build             # build the web UI (once, and after UI changes)
```

Optionally, check whether your model is good enough for the factory:

```bash
npm run factory -- models:qualify --trials 3
```

---

## Environment variables (`.env`)

### Required

| Variable | Description | Example |
|---|---|---|
| `LLM_PROVIDER` | Provider name used in the generated Pi config | `software-factory` |
| `LLM_API` | `openai-completions` \| `openai-responses` \| `anthropic-messages` \| `google-generative-ai` | `openai-completions` |
| `LLM_BASE_URL` | Inference endpoint | `https://your-provider.com/v1` |
| `LLM_API_KEY` | API key (held in memory only, never written to disk) | `sk-...` |
| `LLM_MODEL_ID` | Model to use | `your-model` |

> **Gemini:** use the native API (`LLM_API=google-generative-ai`, `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta`), not the `/openai` compatibility layer.

### Model capabilities (recommended)

| Variable | Default | Description |
|---|---|---|
| `LLM_CONTEXT_WINDOW` | `32768` | Context window in tokens |
| `LLM_MAX_TOKENS` | `8192` | Max output tokens |
| `LLM_REASONING` | `false` | Whether the model supports reasoning |
| `LLM_TEMPERATURE` | `0.2` | Sampling temperature |
| `LLM_CONSTRAINED_SAMPLING` | `prefer` | `prefer` \| `require` \| `off`: JSON-schema-constrained tool arguments |
| `LLM_RETRY_MAX` / `LLM_RETRY_BASE_DELAY_MS` | `3` / `2000` | Backoff for transient errors |

### Cost tracking (optional)

USD per million tokens, shown in status reports and on the Metrics page.

| Variable | Example |
|---|---|
| `LLM_PRICE_INPUT` | `0.15` |
| `LLM_PRICE_OUTPUT` | `0.60` |
| `LLM_PRICE_CACHE_READ` | `0.075` |
| `LLM_PRICE_CACHE_WRITE` | `0` |

### Security & secrets

| Variable | Description |
|---|---|
| `FACTORY_SECRET_KEY` | Encrypts stored Git tokens, saved repository `.env` files and pasted MCP tokens. Generate it with `openssl rand -hex 32`. If you change it, the stored data can no longer be read. |
| `FACTORY_SANDBOX` | Where repository scripts run: `host` (default), `auto`, or `container` (Docker/Podman) |
| `FACTORY_UNTRUSTED` | `refuse` (default) or `allow`. Without a container, remote repos run only when trusted. |
| `FACTORY_TRUSTED_SOURCES` | Comma-separated URL prefixes that count as trusted, e.g. `https://github.com/my-org/` |

### Private repositories (optional)

Use these when this machine's git is not signed in. They are used for clone, the branch picker, push and pull requests.

| Variable | Description |
|---|---|
| `FACTORY_GIT_TOKEN` | GitHub/GitLab personal access token for HTTPS remotes |
| `FACTORY_GIT_USERNAME` | `x-access-token` (GitHub) or `oauth2` (GitLab) |
| `FACTORY_GIT_TOKEN_HOSTS` | Hosts the token may be sent to (default `github.com`) |
| `FACTORY_GIT_SSH_KEY` | Path to a passphrase-less SSH key for `git@…` remotes |
| `FACTORY_GIT_SSH_KNOWN_HOSTS` | Optional known_hosts file. Unset: the factory trusts a host on first use. |

### Status reports & factory floor (optional)

| Variable | Default | Description |
|---|---|---|
| `FACTORY_REPORT_EVERY_MIN` | `3` | Minutes between status reports (`0` = only at the end) |
| `FACTORY_TEAM` | repo name | Team name in the report header |
| `FACTORY_FLOOR_URL` | none | Endpoint that receives each report as a JSON heartbeat |
| `FACTORY_FLOOR_TOKEN` | none | Bearer token for the floor. Set both floor variables or neither. |

### Tuning (optional)

| Variable | Default | Description |
|---|---|---|
| `FACTORY_QUESTIONS_PER_STEP` / `FACTORY_QUESTIONS_PER_RUN` | `2` / `8` | Limits on non-blocking agent questions (`0` turns them off) |
| `LLM_MODEL_ID_<ROLE>` | none | Per-role model routing. Roles: `TRIAGE`, `EXPLORER`, `PLANNER`, `IMPLEMENTER`, `ANALYST`, `REVIEWER`, `COMPOSER`, `CURATOR`, `ARCHITECT` |
| `FACTORY_MAX_TOOL_CALLS_<ROLE>` | varies | Tool-call budget per agent (e.g. Implementer 40, Reviewer 14) |
| `LLM_COMPAT_<FLAG>` | presets | Provider quirks, e.g. `LLM_COMPAT_SUPPORTS_DEVELOPER_ROLE=false` |
| `FACTORY_MCP_CONFIG` | `.factory/mcp.json` | MCP server config location |
| `FACTORY_HOME` | `./.factory` | Factory state directory |

See [`.env.example`](.env.example) for the full annotated list.

---

## Run

### Web UI

```bash
npm run web:build                      # if not built yet
npm run factory -- serve               # → http://127.0.0.1:4317
npm run factory -- serve --port 8080   # custom port
```

From the UI you can start runs (repo URL or local path, base branch, task), watch them live, answer questions, edit the commit plan, approve and push.

**UI development:**

```bash
npm run web:demo    # server with a scripted model and runs in every state (no LLM needed)
npm run web:dev     # Vite hot reload against a running `factory serve`
```

### CLI

```bash
# Start a run: stops with a commit plan awaiting approval
npm run factory -- run --repo https://github.com/you/repo.git --task "Add a cancel-order endpoint"
npm run factory -- run --repo ./local/path --branch develop --task-file task.md

# Review, approve and push
npm run factory -- runs                                   # list runs
npm run factory -- commits <run>                          # show the commit plan
npm run factory -- commits <run> set C2 --subject "feat(orders): add cancel endpoint"
npm run factory -- commits <run> merge C1                 # merge C1 into the next commit
npm run factory -- approve <run>                          # create the commits
npm run factory -- push <run> --pr                        # push factory branch and open a PR
npm run factory -- push <run> --to-base                   # or merge into the base branch and push
```

`<run>` is a run ID or any unique prefix or suffix of one. While `factory run` is running you can type a line and press Enter to change the request (start the line with `!` to interrupt the current step), or answer a question with `?Q2 <answer>`.

<details>
<summary>All CLI commands</summary>

| Area | Command |
|---|---|
| Run | `run --repo <url\|path> [--branch] (--task \| --task-file) [--auto-commit] [--trust]` |
| Web | `serve [--port 4317]` |
| After a run | `answer`, `runs [--archived]`, `archive`, `unarchive`, `delete`, `commits`, `approve`, `push`, `pr` |
| Evaluation | `eval [--task] [--context p1\|p2] [--review off] [--check-oracles] [--retrieval]`, `models:qualify` |
| Metrics | `stats [--since <days>] [--repo] [--json]` |
| Learning | `lessons [--repo]`, `lessons forget <id>` |
| MCP | `mcp list \| test \| login \| add \| add-json \| remove \| enable \| disable \| agents` |
| Security | `sandbox`, `credentials [list\|add\|remove]`, `env [list\|set\|show\|remove]`, `audit` |
| Setup | `config:generate` |

Common options: `--env <path>` (default `./.env`), `--rate-limit-wait <s>` (default 30).
Exit codes for `run`: `0` ready or committed, `2` needs input, `3` not committed, `1` error.

</details>

---

## Features

- **Human in the loop, without blocking**
  - **Change requests mid-run:** *Send change* reaches the agent after its current step. *Interrupt & apply now* restarts the step with your change. The factory then re-plans the remaining work.
  - **Non-blocking questions:** agents ask only about crucial assumptions or real knowledge gaps. The run continues with the recommended option until you answer.
  - **Blocking questions, escalations and failures** are handled in the UI or CLI. You pick an answer, accept the change, or retry with guidance.
- **Guarded Git workflow**
  - One commit per unit of work. The final tree is checked hash-for-hash against the reviewed tree.
  - Your push confirmation becomes a single-use, 15-minute approval token. Pushes are never forced and use an explicit refspec.
  - You can push the `factory/…` branch (optionally opening a PR) or merge into the base branch.
- **Repository intelligence:** a tree-sitter symbol index (JS/TS, Python, Go, Rust, Java), a dependency graph, BM25 retrieval and detected conventions feed a context pack sized to each agent's budget.
- **Baseline-aware validation:** a failing check counts against the change only if it passed on the original code. A hygiene step blocks credentials and conflict markers.
- **Status reports & heartbeats:** periodic reports (task, stage, tests, commits, cost) appear in the 📋 Status tab. They can also be POSTed to a factory floor.
- **MCP servers:** connect tools the same way you do in Claude Code (local command, remote URL, or pasted `mcpServers` JSON, with OAuth). You choose per agent which servers it gets, and destructive tools are filtered out.
- **Private repos & per-repo `.env`:** HTTPS tokens or SSH keys for private remotes. Each repository's `.env` is saved encrypted and written to the workspace before installs and tests. Agents can never read it.
- **Metrics & learning:** `factory stats` and the Metrics page show quality and cost per model, repo and agent role. The factory also keeps per-repository lessons.
- **Run housekeeping:** archive finished runs, restore them, or delete archived runs permanently. Every action is recorded in an audit log (`factory audit`).
- **Local-only security:** the server listens on `127.0.0.1`, rejects foreign `Host` headers and requires a per-process session token. Repository scripts run with a scrubbed environment, or in a container with `FACTORY_SANDBOX=container`.

> ⚠️ The factory runs each repository's own install, build and test scripts, the way a CI runner would. By default they run on this machine, so only use it on repositories you trust, or enable container sandboxing.

---

## Project structure

| Path | Purpose |
|---|---|
| `packages/config` | `.env` → config, Pi `models.json` / `settings.json` generation, endpoint presets |
| `packages/core` | Typed contracts between stages (TypeBox) |
| `packages/pi-runtime` | Locked-down Pi sessions with schema-validated results, guard extension, secret redaction |
| `packages/git` | Clone, branch, snapshot, commit, guarded push |
| `packages/repo-intel` | Stack detection, command discovery, symbol index, dependency graph, retrieval, conventions |
| `packages/validation` | Sandboxed checks, baseline comparison, diff hygiene |
| `packages/agents` | Agent specs and prompts: Triage, Explorer, Planner, Implementer, Failure Analyst, Reviewers, Commit Composer |
| `packages/orchestrator` | The run pipeline: tiering, unit loop, review ⇄ correction loop |
| `apps/cli` | The `factory` command |
| `apps/server` | HTTP API + Server-Sent Events, run manager |
| `apps/web` | React UI |
| `eval/` | Fixture repos and tasks graded by hidden tests; retrieval benchmark |

Run state lives in `.factory/runs/<id>/`: the workspace, `state.json`, `events.jsonl`, logs, artifacts and every Pi session.

---

## Development

```bash
npm test                                   # vitest, including end-to-end runs against a scripted mock LLM
npm run typecheck
npm run factory -- eval                    # graded tasks on fixture repos
npm run factory -- eval --check-oracles    # every hidden test must fail on its untouched fixture
npm run factory -- eval --retrieval        # retrieval recall benchmark
```
