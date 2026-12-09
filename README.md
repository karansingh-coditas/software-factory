# AI Software Factory

Autonomous, model-efficient software factory built on the [Pi](https://github.com/earendil-works/pi) agent harness.
Design: [`BLUEPRINT.md`](BLUEPRINT.md) · Brief: [`writing-block.md`](writing-block.md)

## Status: Phase 0 — Foundations

| Package | What it does |
|---|---|
| `packages/config` | Parses `.env` (without touching `process.env`), generates Pi `models.json` / `settings.json` into a factory-owned agent dir. The API key is never written to disk. |
| `packages/core` | Typed contracts between stages (TypeBox: schema = type = validator = tool parameters). |
| `packages/pi-runtime` | `invokeAgent()`: one agent spec → one fresh, locked-down Pi session → one schema-validated result via `submit_result`. Guard extension (tool allowlist, workspace fence, protected files, denied commands, secret redaction). |
| `apps/cli` | `factory config:generate`, `factory models:qualify`. |

Untrusted repositories cannot influence the agent: project trust is off, and repo `.pi/` extensions, `SYSTEM.md`, skills, prompt templates and `AGENTS.md` are not loaded (covered by tests with a planted malicious workspace).

## Quick start

Requires Node ≥ 22.19.

```bash
npm install
cp .env.example .env          # fill in your endpoint
npm run factory -- config:generate
npm run factory -- models:qualify --trials 3
```

`models:qualify` runs verifiable probes (nested structured output, read-and-report, exact-match edit, strict classification) against your model and writes `.factory/model_profile.json`. It exits 0 when qualified, 2 when not.

## Development

```bash
npm test            # vitest (includes end-to-end Pi sessions against a scripted mock LLM)
npm run typecheck
```
