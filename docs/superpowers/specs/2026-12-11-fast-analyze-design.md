# Fast analyze: host-first, persistent project environments, lazy baseline

Approved 2026-12-11.

## Why
The analyze phase took ~15 min on orderAuto (Docker, Windows): every run re-downloads and re-installs
all dependencies into a per-run `tools/` folder (uv 2m51s, npm ci 4m04s, sequential), then runs every
check on the unchanged code (baseline), where the frontend tests alone ran 10+ min through Docker's
Windows file sharing. The user's repositories are already tested; the factory only needs to know
whether *its* change broke something.

Goal: analyze in ~1-2 min from the second run on the same project.

## Goals
1. **Docker deprecated.** Default sandbox becomes `host`. Container code stays, opt-in only
   (`FACTORY_SANDBOX=container|auto`). Local paths remain trusted; untrusted remote repos keep the
   existing refuse policy.
2. **Persistent per-project environments** in `<FACTORY_HOME>/envs/<repo-key>/<project-dir>/`,
   where repo-key is derived from the run source (local path or URL) so the same project maps to the
   same env across runs.
   - Python: the venv lives there (`UV_PROJECT_ENVIRONMENT` / pip venv path); each run re-syncs it to
     the lockfile (seconds when unchanged).
   - Node: `node_modules` must stay in the workspace; installs use a shared, persistent npm cache and
     `npm ci --prefer-offline --no-audit --no-fund`.
   - Shared download caches: in host mode, installs use the user's OWN npm/uv/pip caches (already warm
     from their everyday work on this PC), so a package version used anywhere on the PC installs
     near-instantly. (Revised during planning: this replaces both a separate `<FACTORY_HOME>/cache` and
     the idea of a pre-filled "common packages" venv, which `uv sync`'s exact-match behaviour would
     strip or conflict with.) The cache locations are set explicitly so this also holds on Linux/macOS,
     where the hardened HOME would otherwise hide them.
   - Concurrent runs on the same project must not sync the same env at the same time (per-env lock).
     A run that finds the env locked falls back to a per-run env (old behaviour) instead of waiting.
3. **Pruning.** Each env records its last use. At the start of every run, envs unused for 60 days are
   deleted (locked envs are skipped). The user's own download caches are never pruned: they belong to
   the user's everyday tooling.
4. **Parallel installs.** Install commands for different project dirs run concurrently.
5. **Lazy baseline.** No checks on the unchanged code during analyze. Checks run after the change;
   for each check that fails, that check alone runs on the base commit (in a temporary worktree or
   stashed state) to decide pre-existing vs. new failure, and the result is cached for the run. The
   existing flaky re-run logic applies to the lazy result.
   New empty-repository scaffolds keep the full upfront check run (the scaffold must pass its checks).
6. **Tooling-generated files stay out of the change.** Today the upfront baseline reveals files that
   checks rewrite (e.g. a test script stamping a tracked file). Without it, files that change *while a
   check runs* (no agent edits happen then) are detected as tooling output and kept out of the change.

## Non-goals
- No prebuilt Docker images, no Docker volume caching.
- No per-file "affected tests only" selection; the full checks run once after the change.

## Anti-goals
- A run must never blame itself for (or try to fix) a failure that already existed on the base commit.
- One run's dependency changes must not leak into another run's validation (re-sync to the lockfile
  every run).

## Approaches considered
- **Persistent Docker volumes per lockfile hash**: fast but keeps Docker, the slow part on Windows. Rejected.
- **Pre-filled common-packages venv**: conflicts with `uv sync` exactness. Replaced by shared caches.
- **Host + persistent envs + shared caches + lazy baseline** (picked): biggest win, smallest change.

## Left to the builder
Repo-key format, lock mechanism, exactly how the base-commit check is isolated, UI/event wording
(baseline-on-demand events should be visible in the run timeline).
