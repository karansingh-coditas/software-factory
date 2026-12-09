# AI Software Factory — Engineering Blueprint

> Status: Draft v1 · 2026-12-10 · Source brief: `writing-block.md`
>
> This document answers the 15 planning objectives in the brief. It covers the architecture, the workflows, what each component and agent does, the data contracts between them, and a roadmap for building the factory in stages.
>
> **Pi facts** were checked against `earendil-works/pi` (packages `@earendil-works/pi-*`, MIT, Node ≥ 22.19). Anything marked **[verify in P0]** comes from the docs but has not been exercised yet. Phase 0 must confirm it before we build on it.

---

## 0. Executive Summary

The factory is a **deterministic workflow engine that calls small, specialised LLM agents at narrow, well-defined points**. It is not one large autonomous agent. The guiding rule:

> **Code decides *what happens next*. The model decides *what to write*.**

- **Orchestration is a state machine** written in TypeScript. Stage transitions, retry limits, approval gates, Git operations and validation are all deterministic code.
- **Each LLM call is a short, fresh Pi session.** It has one job, a curated context pack, an allowlist of tools, and a schema-validated result that it returns through a `submit_result` tool.
- **Repository understanding is mostly deterministic.** Manifests, a symbol index, an import graph, command discovery and baseline test runs come from tools. The LLM only summarises.
- **Quality comes from layered validation and bounded feedback loops.** We compare against a baseline taken *before* any change, run a separate read-only reviewer, and escalate to a human once the retry budget runs out.
- **Git safety is enforced by code, not by prompts.** Work happens on a dedicated branch. The commits are rebuilt from per-unit snapshots, and the final tree is checked hash-for-hash against the reviewed tree. A guarded push runs only after explicit approval.
- **Pi is used as a library** (`createAgentSession` SDK). It gets a factory-owned agent directory, a generated `models.json`, a guard extension, and project trust disabled, so a cloned repository can never load its own Pi extensions.

---

## 1. System Architecture

### 1.1 Component view

```mermaid
flowchart LR
  subgraph Client
    UI[Web UI<br/>React + SSE]
  end

  subgraph ControlPlane[Control Plane - Node service]
    API[API Server<br/>REST + SSE]
    ORCH[Orchestrator<br/>workflow state machine]
    HITL[HITL Gateway<br/>questions / approvals]
    STORE[(State Store<br/>SQLite → Postgres)]
    ART[(Artifact Store<br/>run files)]
    SEC[Secrets Vault<br/>.env + encrypted tokens]
  end

  subgraph Worker[Run Worker - one per run, sandboxed]
    RT[Agent Runtime<br/>Pi SDK adapter]
    GUARD[Guard Extension<br/>tool_call policy]
    RI[Repo Intelligence]
    CTX[Context Manager]
    VAL[Validation Service]
    GIT[Git Service]
    WS[/Workspace<br/>cloned repo/]
  end

  subgraph Pi[Pi harness - library]
    PISDK[pi-coding-agent SDK]
    PIAI[pi-ai providers]
  end

  LLM[(OpenAI-compatible<br/>inference endpoint)]
  REMOTE[(Git remote)]

  UI <--> API
  API <--> ORCH
  ORCH <--> HITL
  ORCH <--> STORE
  ORCH --> ART
  ORCH <-->|commands / events| RT
  RT --> PISDK --> PIAI --> LLM
  PISDK --- GUARD
  RT --> CTX --> RI
  ORCH --> VAL
  ORCH --> GIT
  RI --> WS
  VAL --> WS
  GIT --> WS
  PISDK -->|tools| WS
  GIT -->|guarded push| REMOTE
  SEC -.->|scoped, ephemeral| GIT
  SEC -.->|LLM key via env interpolation| PIAI
```

### 1.2 Component boundaries

The brief (§7) asks for a clear split between these concerns. Each one is owned by a separate package (layout in §16).

| Concern | Owner | Responsibility | Does NOT do |
|---|---|---|---|
| Core execution | **Pi** (`pi-coding-agent`, `pi-agent-core`, `pi-ai`) | LLM calls, streaming, tool calling, the agent loop, sessions, compaction | Workflow, Git policy, validation decisions |
| Orchestration | `@factory/orchestrator` | Stage state machine, retry budgets, gates, checkpoints, resume | Talk to the LLM directly |
| Agents | `@factory/agents` | Declarative `AgentSpec`s: prompt, tools, output schema, budget | Choose the next stage |
| Agent runtime | `@factory/pi-runtime` | Turn an `AgentSpec` plus input into a Pi session; enforce the structured result; guard extension; sandboxed tools | Decide what an agent is for |
| Context & state | `@factory/context`, `@factory/store` | Context packs, token budgets, knowledge base, persistence | — |
| Repo intelligence | `@factory/repo-intel` | Inventory, stack detection, symbol index, repo map, command discovery, baseline | Edit code |
| Git | `@factory/git` | Clone, branch, snapshot, commit composition, guarded push | Contact the remote without an approval token |
| Validation & QA | `@factory/validation` | Run tests, lint and build; parse results; diff against baseline; diff hygiene | Judge semantics (that is the Reviewer agent's job) |
| UI & HITL | `apps/web`, `@factory/hitl` | Task intake, live progress, questions, commit editor, push approval | — |
| Model config | `@factory/config` | `.env` → `models.json` / `settings.json` generation; model qualification | — |

### 1.3 Key architectural decisions

| # | Decision | Rationale | Alternative considered |
|---|---|---|---|
| AD-1 | **TypeScript / Node 22 throughout** | Pi is a TS library, so in-process SDK use means no glue layer | Python orchestrator driving Pi over RPC (adds a language boundary for no gain) |
| AD-2 | **Pi via SDK, not CLI/RPC** | Typed events, custom tools as functions, direct structured results | `pi --mode rpc` subprocess. We keep it as a fallback if in-process isolation is ever needed. `RpcClient` exists. |
| AD-3 | **Fresh Pi session per agent invocation** | Small models get worse as context grows. Short sessions stay focused and reproducible. | One long session per run (context bloat, drift) |
| AD-4 | **Results via `submit_result` tool with a TypeBox schema** | Tool-call argument validation is the most reliable structured output for open models | Parsing JSON from free text (kept as a fallback, §4.4) |
| AD-5 | **One worker per run, in a container** | Isolates execution, filesystem, network and secrets per run | Shared host workspace |
| AD-6 | **SQLite first, Postgres-ready schema (Drizzle ORM)** | No operational cost at the start. Migrating later is cheap. | Postgres from day one |
| AD-7 | **Commits composed at the end from per-unit snapshots** | Matches the brief: commits are created only after approval, and their messages can still be edited | Committing as we go on the working branch |

---

## 2. Workflow Orchestration

### 2.1 Run state machine

Each run is one task on one repository. A run is a persisted state machine. Every transition is written to the store *before* side effects run, so any run can resume after a crash from its last checkpoint.

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> PREPARING: clone + branch
  PREPARING --> ANALYZING: repo has code
  PREPARING --> BOOTSTRAPPING: repo empty
  ANALYZING --> CLARIFYING
  BOOTSTRAPPING --> CLARIFYING
  CLARIFYING --> WAITING_HUMAN: critical gap
  WAITING_HUMAN --> CLARIFYING: answered
  CLARIFYING --> PLANNING
  PLANNING --> WAITING_HUMAN: XL plan / high-impact decision
  WAITING_HUMAN --> PLANNING
  PLANNING --> IMPLEMENTING
  IMPLEMENTING --> IMPLEMENTING: next work unit
  IMPLEMENTING --> VALIDATING: all units done
  VALIDATING --> REVIEWING: no new failures
  VALIDATING --> CORRECTING: new failures
  REVIEWING --> CORRECTING: blocking findings
  REVIEWING --> COMMIT_PREP: clean
  CORRECTING --> VALIDATING
  CORRECTING --> ESCALATED: correction budget exhausted
  ESCALATED --> CORRECTING: human guidance
  ESCALATED --> COMMIT_PREP: human accepts as-is
  COMMIT_PREP --> AWAITING_APPROVAL
  AWAITING_APPROVAL --> COMMIT_PREP: user edits breakdown
  AWAITING_APPROVAL --> COMMITTING: approved
  COMMITTING --> AWAITING_PUSH
  AWAITING_PUSH --> PUSHING: push approved
  PUSHING --> DONE
  AWAITING_PUSH --> DONE: user declines push (branch kept locally)
  CREATED --> CANCELLED
  ANALYZING --> FAILED
  PUSHING --> FAILED
```

Every state can also move to `CANCELLED` (user) or `FAILED` (unrecoverable). Those edges are left out of the diagram.

### 2.2 Stage definitions

| Stage | Kind | Inputs | Outputs (artifacts) | Agents used | Exit / gate |
|---|---|---|---|---|---|
| PREPARING | Deterministic | repo URL, credentials ref, task text | workspace, `git_state.json`, working branch | — | Clone OK, default branch found, branch created |
| ANALYZING | Mostly deterministic | workspace | `repo_profile.json`, `repo_map.json`, `baseline.json`, module cards | Repo Analyst (summaries only) | Profile complete; baseline recorded (even if red) |
| BOOTSTRAPPING | Hybrid | requirements | `stack_decision.json`, scaffold | Architect, Implementer | Stack chosen (HITL if ambiguous); scaffold builds |
| CLARIFYING | LLM + rules | task, repo profile | `task_brief.json` (requirements, assumptions, questions, tier) | Triage | No blocking questions left |
| PLANNING | LLM, tier-sized | brief, context pack | `plan.json` (work units, acceptance criteria) | Planner (skipped for tier S) | Plan passes structural checks |
| IMPLEMENTING | Loop over units | plan, unit | code changes, `unit_result.json`, snapshot ref | Implementer, Fixer | Unit-level checks green, or unit budget used up |
| VALIDATING | Deterministic | workspace, baseline | `validation_report.json` | Failure Analyst (only on failure) | No *new* failures vs baseline |
| REVIEWING | LLM, read-only | diff, brief, plan | `review.json` (findings) | Reviewer(s) | No blocking findings |
| CORRECTING | LLM loop | findings or failures | code changes | Fixer | Back to VALIDATING. Max 2 rounds, then ESCALATED. |
| COMMIT_PREP | Hybrid | unit snapshots, final diff | `commit_plan.json` | Commit Composer (messages) | Plan covers the final diff exactly |
| AWAITING_APPROVAL | Human | commit plan | edited commit plan | — | Explicit approval |
| COMMITTING | Deterministic | approved plan | commits on working branch | — | Final tree hash == reviewed tree hash |
| AWAITING_PUSH / PUSHING | Human + deterministic | commits | pushed branch, `run_summary.json` | — | Explicit push approval; pre-push checks pass |
| LEARNING (post-run) | LLM, async | run history | knowledge updates | Curator | — |

### 2.3 Orchestrator mechanics

- **Stage handlers** are plain async functions: `(run, ctx) => StageResult`. `StageResult` is one of `next(state)`, `wait(question)`, `retry(reason)` or `fail(error)`. The orchestrator owns the loop, the persistence and the retry accounting.
- **Budgets** are data, not code (`config/budgets.ts`):

  | Budget | Default |
  |---|---|
  | Implementer attempts per work unit | 3 |
  | Review/correction rounds per run | 2 |
  | Re-asks when an agent does not call `submit_result` | 2 |
  | Wall-clock per stage | 30 min (configurable) |
  | Token budget per run | configurable; soft warning at 80 % |

- **Checkpointing:** before an LLM call the orchestrator writes `stage_started`, and afterwards `stage_completed` with its artifacts. On resume, finished stages are skipped and work units restart from their last snapshot ref.
- **Concurrency:** one run per worker. The control plane caps concurrent runs (`FACTORY_MAX_CONCURRENT_RUNS`). Work units run **sequentially** in v1. Small models plus shared files make parallel edits a correctness risk. Reviewers *can* run in parallel because they are read-only.
- **Events:** every transition and every Pi event we care about is appended to `run_events`. The API streams them to the UI over SSE.

---

## 3. Agent Architecture

### 3.1 Principles

1. **One job per agent.** A short system prompt (≤ 1.5k tokens), one output schema, and the minimum tool set.
2. **Read-only by default.** Only Implementer, Fixer and Architect/Scaffolder can write files.
3. **Agents never talk to each other directly.** The orchestrator passes **typed artifacts** between them. This is the "communication contract".
4. **Agents never touch Git, the network or approvals.** The Guard extension enforces this (§14).
5. **The reviewer never sees the implementer's reasoning.** It sees only requirements, the plan and the diff, so its judgement is not anchored.

### 3.2 Agent roster

| Agent | Purpose | Tools (Pi) | Input artifact | Output schema | Model call volume |
|---|---|---|---|---|---|
| **Triage** | Classify the task, extract requirements, log assumptions, raise questions, assign a size tier | none | task text, repo profile summary | `TaskBrief` | 1 per run |
| **Repo Analyst** | Summarise modules and conventions from deterministic facts plus sampled files | `read`, `grep`, `find`, `ls` | inventory, symbol data | `ModuleCard[]`, `ConventionCard` | N modules (cached by content hash) |
| **Explorer** | Answer a focused question about the code ("where is auth handled?") | `read`, `grep`, `find`, `ls` | question, repo map | `ExplorationAnswer` (files, symbols, notes) | On demand |
| **Architect** | Empty repos: propose stack and structure; for L/XL tasks: design notes | `read`, `ls` | brief | `StackDecision` / `DesignNote` | 0–1 per run |
| **Planner** | Break the task into ordered work units with acceptance criteria | `read`, `grep`, `find`, `ls` | brief, context pack | `Plan` | 1 per run (skipped for S) |
| **Implementer** | Carry out one work unit | `read`, `edit`, `write`, `grep`, `find`, `ls`, `sandbox_exec` (allowlisted commands) | `WorkUnit`, context pack | `UnitResult` | 1–3 per unit |
| **Failure Analyst** | Turn raw test/build output into precise fix tasks | `read`, `grep` | `ValidationReport` (failures only) | `FixTask[]` | Only on failure |
| **Reviewer** | Check one concern (requirements, correctness, conventions, tests) against the diff | `read`, `grep`, `find` | diff, brief, plan, checklist | `ReviewFinding[]` | 1–4 per round |
| **Fixer** | Apply fix tasks or findings | same as Implementer | `FixTask[]` / findings, context | `UnitResult` | Per correction round |
| **Commit Composer** | Write Conventional Commit messages for groups computed deterministically | none | commit groups + diffstats + unit summaries | `CommitMessage[]` | 1 per run |
| **Curator** | Distill durable lessons from the run | none | run event digest | `KnowledgeUpdate[]` | 1 per run (async) |

### 3.3 Communication contracts (core types)

All contracts live in `@factory/core/contracts.ts` as **TypeBox** schemas. TypeBox is the schema library Pi uses for tool parameters, so the same schema serves as the TS type, the runtime validator and the `submit_result` tool definition.

```ts
type Tier = "S" | "M" | "L" | "XL";

interface TaskBrief {
  summary: string;                       // one sentence
  taskType: "bugfix" | "feature" | "refactor" | "chore" | "docs" | "new_project";
  requirements: { id: string; text: string; source: "user" | "inferred" }[];
  assumptions: { id: string; text: string; impact: "low" | "medium" | "high" }[];
  questions: HumanQuestion[];            // only those that are truly blocking
  tier: Tier;
  tierSignals: string[];                 // why this tier
  outOfScope: string[];
}

interface WorkUnit {
  id: string;                            // "U1"
  title: string;                         // becomes the default commit subject
  intent: string;                        // what and why, ≤ 5 sentences
  targetFiles: string[];                 // expected files (soft scope fence)
  newFiles: string[];
  dependsOn: string[];
  acceptanceCriteria: { id: string; text: string; check: "test" | "build" | "review" | "manual" }[];
  validation: { commands: string[] };    // chosen from discovered commands
}

interface Plan { tier: Tier; approach: string; units: WorkUnit[]; risks: string[]; designNoteRef?: string }

interface UnitResult {
  unitId: string;
  status: "done" | "partial" | "blocked";
  filesChanged: string[];
  summary: string;
  testsAddedOrUpdated: string[];
  blockers?: string[];
}

interface ValidationReport {
  commands: { cmd: string; exitCode: number; durationMs: number; logRef: string }[];
  failures: { kind: "test" | "type" | "lint" | "build"; id: string; message: string; file?: string; line?: number;
              preexisting: boolean }[];  // preexisting = also failed in the baseline
  newFailureCount: number;
}

interface ReviewFinding {
  id: string;
  concern: "requirements" | "correctness" | "conventions" | "tests" | "security" | "scope";
  severity: "blocking" | "major" | "minor" | "nit";
  file?: string; line?: number;
  requirementId?: string;
  problem: string;
  suggestedFix: string;
}

interface CommitPlan {
  baseSha: string;
  branch: string;
  finalTreeSha: string;                  // reviewed tree; must equal the tree after commits
  commits: { id: string; unitIds: string[]; files: string[]; patchRef: string;
             subject: string; body: string; editedByUser: boolean }[];
}

interface HumanQuestion {
  id: string;
  kind: "clarification" | "decision" | "authorization";
  context: string;                       // what the factory knows, plainly stated
  question: string;
  options: { id: string; label: string; tradeoffs: string }[];   // 2–4 options
  recommendedOptionId?: string;
  allowCustom: true;
  blocking: boolean;
}
```

---

## 4. Model Strategy (designing for small open-weight models)

### 4.1 Assumed model profile

The design target is roughly a 7B–32B coder model with a **32k context**, **8k max output**, workable but imperfect tool calling, and weak long-horizon planning. Larger models are a bonus and must not be a requirement.

### 4.2 Techniques and where they apply

| Technique | Where | Mechanism |
|---|---|---|
| **Narrow tasks** | All agents | One work unit or one review concern per call; plans limited to ≤ 15 units |
| **Fresh short sessions** | Agent runtime | New Pi session per invocation; Pi auto-compaction kept on only as a safety net |
| **Curated context** | Context Manager | Deterministic retrieval into a token-budgeted pack (§7); the model does not explore freely |
| **Structured output via tool** | All agents | `submit_result` with a TypeBox schema. Validation errors go back to the model, up to 2 re-asks. |
| **Deterministic work stays deterministic** | Everywhere | Stack detection, command discovery, test parsing, diff grouping, branch naming, commit assembly, hygiene checks |
| **Checklists over open-ended judgement** | Reviewer, Triage | One concern per review pass, with an explicit checklist and examples of each severity |
| **Few-shot exemplars** | Triage, Planner, Commit Composer | One compact gold example per prompt, kept in `agents/<name>/example.json` |
| **Bounded loops with escalation** | Implement / fix / review | Hard attempt limits, then a human with a crisp report |
| **Edit robustness** | Implementer | Pi's `edit` uses exact-match replacement. On a mismatch the tool result tells the agent to re-`read`. Files ≤ 150 lines may be rewritten with `write`. |
| **Low temperature** | All | `samplingParams` in `models.json` (temperature ≈ 0.2; 0 for Triage and Commit Composer) **[verify in P0]** |
| **Self-checking via tools, not reflection** | Implementer | Agents run the unit's allowlisted check commands themselves before submitting |

### 4.3 Model qualification suite (run at setup and whenever the model changes)

`factory models:qualify` runs about 20 small probes against the configured endpoint and writes `model_profile.json`:

- Tool-call well-formedness rate (with a nested-object schema)
- Schema adherence after one corrective re-ask
- Exact-match `edit` success rate on sample files
- Effective context: needle retrieval at 8k, 16k, 24k and 32k
- Latency and tokens/sec

The profile **adapts the runtime**. It sets the context pack budget, whether JSON-in-text fallback mode is on (§4.4), the maximum plan size, and whether multi-concern review is merged into one pass. If a model fails the minimum bar (for example < 80 % valid tool calls after re-ask), the UI warns before a run starts.

### 4.4 Structured-output fallback

If tool calling is unreliable for a given provider or model, the runtime switches the agent's output mode to **fenced JSON**. The prompt asks for a single ```` ```json ```` block. The runtime extracts it, repairs common faults (trailing commas, single quotes, unquoted keys) with a tolerant parser, and validates against the same TypeBox schema. Both modes produce identical artifacts, so the orchestrator never knows which one ran.

### 4.5 Per-role model override (extensibility hook)

v1 uses a single model. The config already allows `LLM_MODEL_ID_<ROLE>` (for example `LLM_MODEL_ID_REVIEWER`) so a stronger or cheaper model can be assigned per agent later. All entries go into the same generated `models.json`.

---

## 5. Pi Integration

### 5.1 How we use Pi

| Pi capability | How the factory uses it |
|---|---|
| `createAgentSession` (SDK) | One session per agent invocation (`@factory/pi-runtime/invokeAgent`) |
| `customTools` / `tools` / `excludeTools` | Per-agent tool allowlist; adds `submit_result` and `sandbox_exec` |
| Extensions (`ExtensionAPI`) | **Guard extension**: `pi.on("tool_call")` blocks or rewrites disallowed calls; `pi.on("tool_result")` redacts secrets; `before_provider_request` enforces token caps |
| `models.json` custom provider | Generated from `.env` (§5.3) |
| `settings.json` | Generated: default provider/model, `defaultProjectTrust: "never"`, compaction and retry settings |
| Sessions (JSONL) | Stored per run under `runs/<id>/pi-sessions/` (`sessionDir`) for audit and debugging; viewable via `--export` HTML |
| Events (`session.subscribe`) | Forwarded to `run_events` and streamed to the UI (`tool_execution_*`, `message_end`, `agent_settled`, usage) |
| Compaction | Left on as a safety net (`reserveTokens` sized to the model); short sessions should rarely trigger it |
| Skills | Optional: ecosystem playbooks (for example "how to add a Prisma migration") as factory-owned skills under the factory agent dir |
| MCP, codemode, tool_search | **Not loaded.** The SDK does not load them by default, and we keep it that way. |

What we **do not** rebuild: the LLM client, streaming, the tool-calling loop, provider adapters, session persistence, or compaction.
What we **build on top**, because Pi deliberately leaves these out: sub-agent orchestration, plan mode, permissions and sandboxing.

### 5.2 Agent invocation (sketch)

```ts
// @factory/pi-runtime/invokeAgent.ts — shape only; exact SDK option names [verify in P0]
export async function invokeAgent<T>(spec: AgentSpec<T>, input: AgentInput, run: RunCtx): Promise<AgentOutcome<T>> {
  let result: T | undefined;
  const submit = makeSubmitTool(spec.outputSchema, (r) => { result = r; });  // registered as a custom tool

  const { session } = await createAgentSession({
    cwd: run.workspaceDir,
    agentDir: run.piAgentDir,                   // factory-owned, NOT ~/.pi/agent
    model: run.models.forRole(spec.role),
    tools: spec.builtinTools,                   // e.g. ["read","grep","find","ls"]
    customTools: [submit, ...spec.customTools(run)],
    sessionManager: run.sessionManagerFor(spec.role),
    resourceLoader: factoryResourceLoader({     // system prompt = spec prompt; guard extension;
      systemPrompt: spec.systemPrompt,          // repo context files are NOT auto-loaded (§14.4)
      extensions: [guardExtension(run.policy.forRole(spec.role))],
    }),
  });

  const unsub = session.subscribe((e) => run.events.forward(spec.role, e));
  try {
    await session.prompt(renderTaskPrompt(spec, input));           // context pack inlined
    for (let i = 0; !result && i < run.budgets.submitReasks; i++) {
      await session.prompt("You have not called submit_result. Call it now with your result.");
    }
    return result ? { ok: true, value: result, usage: collectUsage(session) }
                  : { ok: false, reason: "no_result", usage: collectUsage(session) };
  } finally { unsub(); session.dispose(); }
}
```

`submit_result` validates its arguments against the schema. If they are invalid, it returns the validation errors as the tool result so the model can correct them in the same session. Once the arguments are valid, it stores the result and aborts the session, so the model gets no more turns to wander.

### 5.3 `.env` → Pi configuration

`.env` is the single source of truth. Pi only interpolates `$VAR` inside `apiKey` and header values, so **`baseUrl` and model `id` cannot be env references**. A generator (`factory config:generate`, also run at worker start) writes the files instead:

```env
# .env (factory)
LLM_PROVIDER=software-factory
LLM_API=openai-completions          # or openai-responses / anthropic-messages ...
LLM_BASE_URL=https://your-inference-provider.com/v1
LLM_API_KEY=your-api-key
LLM_MODEL_ID=your-open-weight-model
LLM_CONTEXT_WINDOW=32768
LLM_MAX_TOKENS=8192
LLM_REASONING=false
LLM_TEMPERATURE=0.2
# optional per-role overrides: LLM_MODEL_ID_REVIEWER=...
```

Generated `<FACTORY_PI_AGENT_DIR>/models.json`:

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "software-factory": {
      "baseUrl": "https://your-inference-provider.com/v1",
      "api": "openai-completions",
      "apiKey": "$LLM_API_KEY",
      "models": [
        {
          "id": "your-open-weight-model",
          "name": "Software Factory Model",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 32768,
          "maxTokens": 8192,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "samplingParams": { "temperature": 0.2 }
        }
      ]
    }
  }
}
```

The key stays `"$LLM_API_KEY"`, so **the secret is never written to disk**. Pi resolves it from the worker's environment at request time. Provider `compat` flags (for example `maxTokensField`, `supportsDeveloperRole`, `supportsUsageInStreaming`) are set from optional `LLM_COMPAT_*` variables when a provider needs them.

Generated `<FACTORY_PI_AGENT_DIR>/settings.json` (relevant keys):

```json
{
  "defaultProvider": "software-factory",
  "defaultModel": "your-open-weight-model",
  "defaultProjectTrust": "never",
  "defaultTools": [],
  "compaction": { "enabled": true, "reserveTokens": 8192, "keepRecentTokens": 8000 },
  "retry": { "enabled": true }
}
```

`retry` key names are **[verify in P0]**.

Switching providers or models means editing `.env`, running `config:generate`, then `models:qualify`. Agent code does not change.

---

## 6. Repository Intelligence

Goal: understand a large, unfamiliar codebase **mostly without the LLM**, so that later LLM calls receive small, precise context.

### 6.1 Analysis pipeline

```mermaid
flowchart TD
  A[git ls-files + sizes] --> B[Inventory<br/>languages, vendored/generated filter]
  B --> C[Stack detection<br/>manifests, lockfiles, frameworks]
  C --> D[Command discovery<br/>package scripts, Makefile, CI workflows, tool configs]
  B --> E[Symbol index<br/>tree-sitter: defs, imports, exports]
  E --> F[Import graph + PageRank<br/>→ ranked Repo Map]
  D --> G[Baseline run in sandbox<br/>install, build, lint, test - timeboxed]
  C & F --> H[Convention extraction<br/>lint/format configs + sampled files]
  F --> I[Module cards - LLM<br/>top-N modules, cached by content hash]
  H --> J[Convention card - LLM summarises facts]
  G & I & J & C & D --> K[(RepoProfile + RepoMap + Baseline)]
```

| Step | Deterministic? | Detail |
|---|---|---|
| Inventory | ✅ | `git ls-files`. Excludes vendored and generated files (lockfiles, `dist/`, `*.min.js`, `node_modules`) and binaries. Records language per file. |
| Stack detection | ✅ | Rule table: `package.json`, `pyproject.toml`, `go.mod`, `pom.xml`/`build.gradle`, `Cargo.toml`, `*.csproj`, `composer.json`, `Gemfile`. Framework from dependencies. Package manager from lockfile. |
| Command discovery | ✅ | Ranked candidates for `install`, `build`, `typecheck`, `lint`, `format`, `test`, and `test:file <path>` (targeted). Sources in order: CI workflow steps > package scripts > Makefile > ecosystem defaults. |
| Baseline | ✅ (sandbox) | Runs each discovered command with a timeout before any change. Records pass/fail per test ID. **This is what lets "no new failures" mean something on repos that are already red.** |
| Symbol index | ✅ | `web-tree-sitter` grammars for the main languages; falls back to regex/ctags. Produces definitions, references (approximate) and imports. |
| Repo map | ✅ | Import graph plus PageRank, personalised per query. Renders a compact "file → key symbols" outline that fits a token budget. |
| Module cards | LLM | For top-ranked directories/modules: purpose, key files, public interfaces, gotchas (≤ 150 tokens each). Keyed by the module's git tree SHA, so unchanged modules are never re-summarised. |
| Convention card | LLM over facts | Naming, error handling, test style and location, import style, formatting tool. Built from config files plus 3–5 sampled representative files. |

### 6.2 Scaling to large repos

- Module cards are **lazy**. Only the top N (default 20) are built eagerly; the rest are summarised the first time retrieval selects them.
- Monorepos are detected through workspace manifests (pnpm/yarn/npm workspaces, Nx, Turborepo, Gradle multi-project, Go work). Each package gets its own profile, and the task is routed to the relevant packages.
- Analysis artifacts are cached per `(repo, commit SHA)`. Follow-up runs on the same repo do an incremental update: only changed files are re-indexed.

---

## 7. Context Management

### 7.1 Context pack (per agent invocation)

The Context Manager builds a **token-budgeted pack** deterministically. Budgets are fractions of the qualified effective context:

| Section | Budget (32k model) | Source |
|---|---|---|
| System prompt (agent spec) | ≤ 1.5k | `agents/<name>/system.md` |
| Task slice | ≤ 1k | `WorkUnit` / brief / findings |
| Repo orientation | ≤ 1.5k | Repo profile summary + convention card |
| Relevant map | ≤ 2k | Personalised repo map |
| Relevant code | ≤ 8k | Snippets of target files and their direct dependencies (whole small files, symbol-level slices of large ones) |
| Knowledge | ≤ 1k | Project lessons that match the task (for example "tests require `pnpm build` first") |
| **Reserved for tool I/O + reasoning + output** | **remaining ~17k** | — |

**Retrieval ranking** combines four signals: explicit target files in the work unit, symbol/keyword match (BM25 over symbols and module cards), import-graph proximity to target files, and recent edits in this run. Agents can still `read`/`grep` for more. The pack only gives them a good start, so they spend less on blind exploration.

### 7.2 Memory tiers

| Tier | Lifetime | Store | Contents |
|---|---|---|---|
| Working | One agent invocation | Pi session | Conversation, tool results |
| Run | One run | `runs/<id>/artifacts/` + DB | Brief, plan, unit results, validation reports, findings, decisions, assumptions |
| Project | Across runs on a repo | DB `project_knowledge` + analysis cache | Repo profile, module cards, conventions, verified commands, **lessons**, past decisions |
| Factory | Global | `agents/`, skills | Prompts, ecosystem playbooks |

**Lessons** (written by the Curator after each run) are small, typed facts: `{ scope: "project"|"ecosystem", trigger: string, lesson: string, evidenceRunId, confidence }`. Examples: "Command `npm test` needs `CI=true`", or "Implementer repeatedly forgot to export from `index.ts` in `packages/*`". They are retrieved by trigger match and capped at 1k tokens. Low-confidence lessons expire unless they are confirmed again. Together these make up the **Learning** step in the brief's philosophy.

---

## 8. Implementation Strategy

### 8.1 Right-sized planning tiers

The tier is decided in two parts. **Deterministic signals** set a minimum: the estimated number of files touched (from Explorer/retrieval), whether new dependencies or migrations are needed, public API surface, and repo size. **Triage** then proposes a tier. The final tier is the higher of the two.

| Tier | Typical task | Planning | Units | Human checkpoint | Review |
|---|---|---|---|---|---|
| **S** | Typo, one-function bug, config tweak | None. Brief becomes a single unit directly. | 1 | None before commit approval | 1 combined pass |
| **M** | Small feature, multi-file bugfix | Light plan (approach + units) | 2–5 | None | requirements + correctness |
| **L** | Feature spanning layers, moderate refactor | Design note + full plan + risks | 5–15 | Only if a high-impact assumption exists | All 4 concerns |
| **XL** | Architectural change, new subsystem | Milestones, each planned as an L | Milestones | **Plan approval mandatory** | All 4 concerns per milestone |

### 8.2 Work-unit execution loop

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant C as Context Mgr
  participant I as Implementer (Pi)
  participant V as Validation
  participant G as Git Service
  loop each WorkUnit (in dependency order)
    O->>C: build pack(unit)
    O->>I: invoke(unit, pack)
    I->>I: read / edit / write / sandbox_exec(checks)
    I-->>O: submit_result(UnitResult)
    O->>V: unit checks (format, typecheck, targeted tests)
    alt new failures and attempts < 3
      O->>I: invoke Fixer(failures, pack)
    else green
      O->>G: snapshot(unit) → refs/factory/<run>/U<n>
    else budget exhausted
      O->>O: mark unit blocked → escalate / continue per policy
    end
    O->>V: scope fence check (files outside targetFiles?)
  end
```

- **Scope fence:** a change to a file outside `targetFiles ∪ newFiles` is not blocked. It is **flagged**, and the Reviewer's "scope" concern has to justify it. This enforces the brief's "avoid unrelated modifications".
- **Snapshots:** after each unit, `git add -A && git write-tree` creates a tree object, which is recorded as a commit object on a **private ref** (`refs/factory/<runId>/U<n>`). The working branch history is untouched. Snapshots allow rollback of a failed unit (`git read-tree`/`checkout` of the previous snapshot) and later make commit decomposition trivial (§11.3).
- **New projects:** the Architect proposes a stack. If the user did not specify one and the choice matters, this becomes a HITL decision with 2–3 options. Scaffolding prefers **official generators** (`npm create vite`, `django-admin startproject`, `cargo new`) run in the sandbox over LLM-written boilerplate. The remaining work then goes through the normal plan.

---

## 9. Quality Assurance

### 9.1 Validation layers

| Layer | When | What | Kind |
|---|---|---|---|
| L0 Edit hygiene | After every `edit`/`write` (Guard `tool_result` hook) | Syntax parse via tree-sitter; formatter on the touched file if configured | Deterministic |
| L1 Unit checks | End of each unit | Typecheck, lint on changed files, targeted tests (`test:file`), new tests for the unit | Deterministic |
| L2 Full validation | After all units, and after each correction | Full build + lint + test suite, **diffed against the baseline** | Deterministic |
| L3 Diff hygiene | With L2 | No secrets (gitleaks-style rules); no debug leftovers; no lockfile/manifest churn unless planned; no deleted or skipped tests; no binary blobs; files changed within scope | Deterministic |
| L4 Review | After L2/L3 pass | Reviewer passes per concern, against brief + plan + diff | LLM |
| L5 Human | Commit approval | User reviews the commit breakdown and messages, with a link to the full diff | Human |

### 9.2 Baseline-relative judgement

- Test results are normalised into IDs using parsers for JUnit XML, TAP, pytest, Jest/Vitest JSON and `go test -json`, with a generic exit-code fallback.
- **New failure** = fails now and passed (or did not exist) in the baseline. Pre-existing failures are reported and never blamed on the change.
- If the repo has **no tests**, Tier M+ units must add at least smoke tests where the stack allows it. If the Planner decides a test is impossible, the acceptance criterion is marked `check: "review"`.

### 9.3 Review and correction

- Reviewers are invoked **per concern**: requirements coverage (each requirement ID → covered / partial / missing), correctness, conventions, and tests (each with its own checklist). For tier S they are merged into one pass. When the model profile says the model handles it, merging happens for M as well.
- Only `blocking` and `major` findings start correction. `minor` and `nit` go into the run summary.
- Fix tasks are de-duplicated and grouped per file before going to the Fixer.
- **Escalation** after 2 correction rounds: the UI shows the remaining findings and failures, what was tried, and three options: *give guidance and retry*, *accept as-is (findings recorded in the commit body)*, or *abandon run*.

---

## 10. Human-in-the-Loop

### 10.1 When the factory asks

| Trigger | Detected by | Blocking? |
|---|---|---|
| Critical requirement missing (cannot pick a safe default) | Triage `questions[]` with `blocking: true`, checked by rules | Yes |
| Several approaches with significant trade-offs | Planner/Architect `decision` question | Yes for L/XL; for M, a default with an assumption logged |
| High-impact action: new runtime dependency, DB schema migration, public API break, deleting files/modules, CI/CD changes, auth/security code | Policy rules over the plan **and** the actual diff (deterministic) | Yes (one consolidated question) |
| XL plan | Tier | Yes |
| Correction budget exhausted | Orchestrator | Yes |
| **Commit breakdown approval** | Always | Yes |
| **Push** | Always | Yes |

Everything else follows the brief's autonomy-first rule: **assume, log the assumption with an impact level, and proceed**. Assumptions are shown live in the UI and the user can override them at any time. An override triggers re-planning from the affected stage.

### 10.2 Question UX contract

Each question shows the context, 2–4 options with trade-offs, the factory's recommendation, and a free-text custom answer (`HumanQuestion`, §3.3). Questions are **batched per stage**, so the user sees one prompt rather than a string of interruptions. Non-blocking questions can be given a default that applies after a timeout. Authorizations (push, destructive actions) **never** default.

---

## 11. Git Integration

### 11.1 Branch workflow

```mermaid
sequenceDiagram
  participant U as User
  participant O as Orchestrator
  participant G as Git Service
  participant R as Remote
  O->>G: clone(url, creds) into runs/<id>/workspace
  G->>G: detect default branch (remote HEAD)
  G->>G: inspect state (dirty? detached? submodules? LFS?)
  G->>G: create branch factory/<type>-<slug>-<shortid> from default HEAD
  Note over O,G: implement → validate → review (snapshots on refs/factory/*)
  O->>G: compute CommitPlan from snapshots
  O->>U: show commit breakdown + editable messages
  U-->>O: approve (with edits)
  O->>G: compose commits, verify final tree == reviewed tree
  O->>U: request push approval (shows branch, remote, commit list)
  U-->>O: approve push
  G->>G: pre-push guard checks
  G->>R: push refs/heads/<branch>:refs/heads/<branch> (no force)
  O->>U: run summary
```

### 11.2 Branch and workspace rules

- **Fresh clone per run** under `runs/<runId>/workspace`, so every execution is isolated (brief §3). Clones may use a per-project bare mirror cache (`git clone --reference`) for speed. Shallow clones are avoided by default because history is useful for conventions and for commit-message style.
- **Branch name:** `factory/<taskType>-<kebab-slug ≤ 40 chars>-<runId[0..6]>`, generated deterministically from the brief. An existing remote branch with the same name causes a suffix bump, never a reuse.
- **Uncommitted changes:** a fresh clone has none. When a run *continues* an existing workspace (follow-up task on the same branch), a dirty tree is **never discarded**. It is preserved with `git stash push -u -m "factory-preserve-<runId>"`, recorded in the run, and the user is told. The factory proceeds only if the user confirms.
- Submodules and LFS are detected and reported. The factory does not modify submodule contents in v1.

### 11.3 Commit decomposition

1. Each work unit's change is `diff(snapshot U(n-1), snapshot Un)`. This gives a natural, logical commit unit for free.
2. Changes made during correction rounds are attributed to the unit that **owns the file** (from the unit diffs). A file touched by several units is attributed at hunk level by overlap. Anything left over becomes a `fix:`/`test:` commit placed last.
3. Tier S always produces **one commit**. Tier M+ produces one commit per unit, and units that are too small (for example < 5 changed lines) are merged into their dependents.
4. The Commit Composer writes a Conventional Commit subject (≤ 72 chars) and a body (what and why, acceptance criteria met). It follows the repo's existing style if the git log shows a different convention.
5. In the UI the user can **edit messages, merge commits, split by file, and reorder** commits. These operations work at file level in v1. The plan is re-validated after edits: dependencies stay ordered and every changed path is covered exactly once.

### 11.4 Commit composition and verification

On approval: `git checkout -B <branch> <baseSha>`, then for each planned commit `git apply --index <patch>` and `git commit` (factory author identity, with the user as `Co-authored-by` if configured).
**Invariant:** the tree SHA of the final commit must equal `CommitPlan.finalTreeSha`, the exact tree that was validated and reviewed. If it does not, the run aborts back to `COMMIT_PREP`. For L/XL runs, an optional "bisectable" mode also builds each intermediate commit.

### 11.5 Pre-push guard (deterministic, in `@factory/git`)

Every check must pass:

- [ ] A valid, unexpired, single-use **push approval token** exists for this run.
- [ ] The branch is not the default branch, does not match a protected pattern (`main`, `master`, `develop`, `release/*`, configurable), and starts with `factory/`.
- [ ] The remote URL equals the registered project remote.
- [ ] Refspec is explicit (`refs/heads/X:refs/heads/X`); no `--force`, `--force-with-lease`, `--delete`, or tags.
- [ ] Every commit on `baseSha..HEAD` was created by this run.
- [ ] The diff hygiene report (L3) is clean, or the user acknowledged its findings explicitly.

---

## 12. State and Persistence

### 12.1 Data model (Drizzle, SQLite → Postgres)

```mermaid
erDiagram
  PROJECT ||--o{ RUN : has
  PROJECT ||--o{ PROJECT_KNOWLEDGE : accumulates
  RUN ||--o{ STAGE_EXECUTION : runs
  RUN ||--o{ WORK_UNIT : plans
  RUN ||--o{ AGENT_INVOCATION : calls
  RUN ||--o{ QUESTION : asks
  RUN ||--o{ ASSUMPTION : logs
  RUN ||--o{ VALIDATION_RUN : validates
  RUN ||--o{ FINDING : reviews
  RUN ||--o| COMMIT_PLAN : prepares
  RUN ||--o{ APPROVAL : requires
  RUN ||--o{ RUN_EVENT : emits
  PROJECT { id remoteUrl defaultBranch credentialRef createdAt }
  RUN { id projectId taskText tier state branch baseSha tokenUsage startedAt endedAt }
  STAGE_EXECUTION { id runId stage status attempt startedAt endedAt artifactRefs }
  WORK_UNIT { id runId seq spec status snapshotRef attempts }
  AGENT_INVOCATION { id runId role model promptHash inputTokens outputTokens durationMs outcome piSessionPath }
  QUESTION { id runId kind payload answer answeredBy answeredAt }
  APPROVAL { id runId kind tokenHash grantedBy grantedAt consumedAt }
  RUN_EVENT { seq runId type payload at }
```

### 12.2 Artifact layout on disk

```
runs/<runId>/
  workspace/                 # the clone (worker-mounted)
  pi-agent/                  # per-run Pi agent dir (generated models.json, settings.json)
  pi-sessions/*.jsonl        # every agent session, for audit and debugging
  artifacts/
    git_state.json  repo_profile.json  repo_map.json  baseline.json
    task_brief.json  plan.json  units/U1.result.json ...
    validation/*.json  review/*.json  commit_plan.json  run_summary.json
  logs/                      # raw command output, redacted
cache/projects/<projectId>/  # analysis cache keyed by commit/tree SHA, mirror clone
```

Retention is configurable. Workspaces are deleted N days after `DONE`/`CANCELLED`. Artifacts and summaries are kept.

---

## 13. Extensibility

| Extension point | Mechanism |
|---|---|
| New model or provider | `.env` → `models.json` generation; `models:qualify`; per-role overrides |
| New agent | Add `agents/<name>/{spec.ts, system.md, example.json}`; register in the agent registry |
| New workflow / stage | Stage handlers plus a workflow definition (ordered graph). A "docs-only" or "dependency-bump" workflow can reuse the same stages. |
| New ecosystem | `EcosystemAdapter` interface: `detect()`, `discoverCommands()`, `parseTestOutput()`, `scaffoldGenerators()`. Ship Node/TS, Python, Go and Java first. |
| New validators | `Validator` plugins registered per layer (for example a security scanner in L3) |
| New tools for agents | Pi custom tools (`customTools`) or factory-owned Pi extensions / skills |
| New VCS host features (PR creation) | `GitHostAdapter` (GitHub/GitLab/Bitbucket). PR creation is a later optional stage after push, again behind approval. |
| Policy | `policy.yaml` per factory/project: protected branches, high-impact rules, network allowlist, command allowlist |

---

## 14. Security

### 14.1 Credentials

- **LLM key:** only in `.env` / the secret store. It is injected into the worker's environment for the Pi process and referenced as `"$LLM_API_KEY"` in `models.json`, never as a literal. **The sandboxed command tool gets a scrubbed environment**, so agent-run commands cannot read it.
- **Git credentials:** per-project tokens (fine-grained PAT, deploy key, or GitHub App installation token), encrypted at rest (AES-GCM, key from `FACTORY_SECRET_KEY`). They are handed to the Git Service only for clone and push, through an in-memory `GIT_ASKPASS` helper. They are **never** written to `.git/config`, the remote URL, the workspace, prompts or logs. Prefer least privilege: contents read/write on the one repo, no admin.
- **Redaction:** a secret-pattern scrubber runs on all tool results (Guard `tool_result` hook), logs and events before they are persisted or shown.

### 14.2 Execution isolation

- **One container per run** (Docker/Podman; gVisor or Firecracker-class later). Non-root user, read-only root filesystem, only `runs/<id>/workspace` mounted read-write, CPU/memory/PID limits, wall-clock timeouts.
- **Network policy:** egress denied by default. Allowed: the LLM endpoint (from the Pi process only) and the package registries for the detected ecosystem during install phases. The Git remote is reachable only from the Git Service step, which runs outside the agent's sandbox.
- **Agent command execution:** the built-in `bash` tool is **disabled**. Agents get `sandbox_exec`, a custom Pi tool that runs commands in the run container with the scrubbed environment. It only accepts commands matching the run's allowlist (discovered test/lint/build commands plus read-only utilities). Dependency installs use `--ignore-scripts` where the ecosystem allows it.

### 14.3 Guard extension (Pi `tool_call` hook)

This is defence in depth. Even with good tool allowlists, every call is checked:

- **Paths:** resolved paths must stay inside the workspace. No `.git/` internals, no symlink escapes.
- **Commands:** `git push`, `git remote`, `git config`, `git reset --hard`, `curl`, `wget`, `ssh`, `sudo`, package publishing, and credential-file reads are all blocked. The tool result carries a short reason so the model can recover.
- **Writes:** blocked to protected files (`.github/workflows/*`, `.env*`, lockfiles) unless the plan explicitly scopes them.
- **Budget:** a call is blocked once per-invocation tool-call or token limits are exceeded (`terminate`).

### 14.4 Prompt injection and untrusted repos

- Cloned repos are **untrusted input**. `defaultProjectTrust: "never"` means a repo's `.pi/extensions`, `.pi/settings.json` and `.pi/SYSTEM.md` never load. The factory uses its own agent dir.
- Repo `AGENTS.md` / `CLAUDE.md` / `CONTRIBUTING.md` are useful convention sources. They are **read by Repo Intelligence as data** and summarised into the convention card, not auto-loaded as instructions. The SDK resource loader is configured so it does not inject context files **[verify in P0]**.
- Injection cannot lead to push, exfiltration or secret access. Those capabilities do not exist inside the agent sandbox, and push requires a human-issued token checked by deterministic code.

### 14.5 Factory access

UI/API authentication (OIDC or email-link in v1, single-tenant). Every approval is attributed to a user. Audit log = `run_events` + `approvals` + Pi session files.

---

## 15. Implementation Roadmap

Each phase ends with a **demonstrable exit criterion**. An **evaluation harness** is built early (P1) and grows with every phase, because the success rate on a fixed task set is the factory's main quality metric.

| Phase | Scope | Exit criteria |
|---|---|---|
| **P0 — Foundations & Pi spike** (≈1–2 wk) | Monorepo (pnpm, TS, Vitest); `@factory/config` (`.env` → `models.json`/`settings.json`); `invokeAgent` with `submit_result`; Guard extension skeleton; `models:qualify`. **Confirm every [verify in P0] item.** | A Pi session runs against the custom provider; structured output is valid ≥ 90 % within 2 re-asks on the chosen model; guard blocks `git push` in a test |
| **P1 — Headless happy path + eval harness** (≈2 wk) | CLI `factory run --repo <url> --task "<text>"`: clone, branch, basic stack + command discovery, baseline, **tier S only** (Triage + Implementer), L2 validation, one local commit (no push). Eval harness: 15 small tasks across 3 sample repos (Node, Python, Go) with oracle checks. | ≥ 50 % of eval tasks pass with the target model; zero commits to the default branch; every run reproducible from its artifacts |
| **P2 — Repo intelligence & context packs** (≈2 wk) | Tree-sitter index, repo map, module cards with caching, convention card, context-pack builder with budgets, Explorer agent | Eval pass rate improves measurably over P1; average input tokens per Implementer call ≤ budget |
| **P3 — Planning tiers, work units, review/correct** (≈3 wk) | Tier classifier, Planner, unit loop with snapshots and rollback, Failure Analyst, Fixer, per-concern Reviewers, L3 hygiene, escalation | M-tier eval tasks (multi-file) ≥ 40 % pass; no run exceeds its loop budgets; review findings logged |
| **P4 — Commit decomposition, approval, push** (≈2 wk) | Commit planner from snapshots, Commit Composer, tree-hash invariant, approval tokens, pre-push guard, `GitHostAdapter` for GitHub | Multi-commit runs produce a final tree identical to the reviewed tree; push guard test matrix (default branch, force, wrong remote) all refused |
| **P5 — Web UI & HITL** (≈3 wk) | API + SSE, project/run screens, live stage timeline, assumption log, question cards, commit editor (edit/merge/reorder), push approval, run summary | Full UI journey from the brief (§2) end-to-end on a sample repo |
| **P6 — Sandbox & security hardening** (≈2 wk) | Per-run containers, `sandbox_exec`, egress policy, scrubbed env, secret encryption, redaction, auth, audit | Red-team checklist: malicious repo (planted `.pi/`, injection in README, postinstall script) cannot push, exfiltrate the key, or escape the workspace |
| **P7 — New projects, learning, ecosystems** (≈3 wk) | Empty-repo flow (Architect + generators), Curator + lessons retrieval, Java/.NET adapters, monorepo routing, XL milestones | Empty-repo eval tasks scaffold, build and pass smoke tests; lessons demonstrably reused in repeat runs |
| **P8 — Scale & operate** (ongoing) | Postgres, run queue with multiple workers, metrics dashboard (pass rate, tokens/run, escalation rate), per-role model routing, PR creation | Concurrent runs isolated; cost and quality tracked per model |

**Suggested order of risk retirement:** structured output from the chosen model (P0) → edit reliability (P1) → context sufficiency (P2) → loop convergence (P3). If any of these fails badly, the response is to tighten the deterministic scaffolding (smaller units, more retrieval, stricter schemas), not to add agent autonomy.

---

## 16. Repository Layout (the factory itself)

```
software-factory/
  apps/
    web/                    # React (Vite) UI
    server/                 # Fastify API + SSE + orchestrator host
    cli/                    # `factory` CLI (run, config:generate, models:qualify, eval)
  packages/
    core/                   # contracts (TypeBox), state machine types, errors
    orchestrator/           # stage handlers, workflow definitions, budgets
    agents/                 # <agent>/{spec.ts, system.md, example.json}
    pi-runtime/             # invokeAgent, submit tool, sandbox_exec, guard extension
    repo-intel/             # inventory, stack/command detection, tree-sitter, repo map
    context/                # context pack builder, knowledge retrieval
    validation/             # runners, test parsers, baseline diff, hygiene checks
    git/                    # clone, branch, snapshots, commit composer, push guard
    hitl/                   # questions, approvals, tokens
    store/                  # Drizzle schema, migrations, repositories
    config/                 # env loading, models.json/settings.json generation, policy
    ecosystems/             # node, python, go, java adapters
  eval/
    tasks/                  # task definitions + oracle checks
    repos/                  # pinned sample repos (submodules or fixtures)
  docker/
    worker.Dockerfile
  .env.example
  policy.yaml
```

---

## 17. Open Questions & Risks

| Item | Type | Proposed handling |
|---|---|---|
| Exact `createAgentSession` option names (`resourceLoader`, `agentDir`, custom tool shape), control over context-file loading | Verify | P0 spike, pinned to a Pi version; wrap behind `@factory/pi-runtime` so API drift is contained |
| Pi SDK version churn | Risk | Pin the exact version, add contract tests around `invokeAgent`, upgrade deliberately |
| Chosen open-weight model's tool-calling quality | Risk | Qualification suite plus JSON fallback mode; per-role overrides |
| Repos with slow or flaky test suites | Risk | Timeboxed baseline; flaky detection (re-run failures once in baseline); targeted tests during units |
| Hosting model (single-tenant on-prem vs. multi-tenant service) | Decision | Assume single-tenant v1; container-per-run keeps the multi-tenant path open |
| Git host scope (GitHub only vs. GitLab/Bitbucket) | Decision | GitHub first via `GitHostAdapter`; plain-git push works for any host |
| Should the factory open PRs after push? | Decision | Out of brief scope; optional P8 stage behind approval |
| Windows dev hosts | Constraint | Workers run in Linux containers; the control plane is cross-platform |

---

## 18. Mapping to the Brief

| Brief objective (§8) | Section |
|---|---|
| 1 System Architecture | §1 |
| 2 Workflow Orchestration | §2 |
| 3 Agent Architecture | §3 |
| 4 Model Strategy | §4 |
| 5 Pi Integration | §5 |
| 6 Repository Intelligence | §6 |
| 7 Context Management | §7 |
| 8 Implementation Strategy | §8 |
| 9 Quality Assurance | §9 |
| 10 Git Integration | §11 |
| 11 Human-in-the-Loop | §10 |
| 12 State and Persistence | §12 |
| 13 Extensibility | §13 |
| 14 Security | §14 |
| 15 Implementation Roadmap | §15 |
