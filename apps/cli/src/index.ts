#!/usr/bin/env -S npx tsx
/**
 * `factory` CLI.
 *
 *   factory run --repo <url|path> --task "<text>"   Run one task end to end (local commit, never pushed)
 *   factory eval [--task id,...]                    Run the evaluation suite against fixture repos
 *   factory config:generate                         Validate .env and write the factory-owned Pi agent dir
 *   factory models:qualify                          Run the model qualification suite
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, readEnvFile, writePiAgentDir } from "@factory/config";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { createInterface } from "node:readline";
import { ChangeInbox, QuestionBoard, findRunDir, runTask, taskWithAnswers, type RunMeta, type RunResult } from "@factory/orchestrator";
import { checkOracles, contextRecall, loadTasks, runEval } from "./eval.ts";
import { runRetrievalBenchmark, summarize } from "./retrieval.ts";
import { EndpointError, PROBE_IDS, qualifyModel } from "./qualify.ts";
import { renderEvent, renderResult } from "./render.ts";
import { cmdApprove, cmdArchive, cmdCommits, cmdDelete, cmdPullRequest, cmdPush, cmdRuns } from "./commits-cli.ts";
import { cmdAudit, cmdCredentials, cmdRepoEnv, cmdSandbox } from "./security-cli.ts";
import { cmdLessons } from "./lessons-cli.ts";
import { cmdMcp } from "./mcp-cli.ts";
import { cmdStats } from "./stats-cli.ts";
import { RunManager } from "../../server/src/manager.ts";
import { startServer } from "../../server/src/server.ts";

const EVAL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../eval");

const USAGE = `Usage:

  Run a task
    factory run --repo <url|path> [--branch <name>] (--task "<text>" | --task-file <path>) [--auto-commit] [--trust]
        Clone, understand, plan, implement, review. Starts from --branch (default: the default branch).
        Stops with a commit plan awaiting your approval
        (--auto-commit creates the commits right away). Never pushes.
        --trust: you vouch for a remote repository, so its install/test scripts may run on this
        machine when no container engine (Docker/Podman) is available to isolate them.

  Web UI
    factory serve [--port 4317]                          start the web UI on http://127.0.0.1:<port>

  After a run
    factory answer <run> <Q-id>=<option-id|text> ...     answer a run's questions; starts the follow-up run
    factory runs [--archived]                            list runs (or the archive)
    factory archive <run> / factory unarchive <run>      hide a run from the list / restore it (data is kept)
    factory delete <run> | --all-archived [--yes]        permanently delete archived run(s) and their data
    factory commits <run>                                show the commit plan
    factory commits <run> set <C#> --subject "..." [--body "..."]
    factory commits <run> merge <C#>                     merge a commit into the next one
    factory approve <run>                                create the planned commits on the factory branch
    factory push <run> [--confirm <branch>] [--pr [--draft]]   push the branch (asks you to type its name); --pr also opens a PR
    factory push <run> --to-base [--confirm <base>]          merge into the run's base branch (e.g. main) and push that instead
    factory pr <run> [--draft]                           open a GitHub pull request for a pushed run

  Evaluation
    factory eval [--task <id,...>] [--context p1|p2] [--review off] [--check-oracles] [--retrieval]
    factory models:qualify [--trials <n>] [--probe <id,...>] [--delay <s>]

  Metrics
    factory stats [--since <days>] [--repo <name>] [--json]   quality and cost per model, repository and agent role

  Learning
    factory lessons [--repo <url|path>]                  what the factory learned about each repository
    factory lessons forget <lesson-id>                   delete a lesson

  MCP servers (tools the agents may use, connected like Claude Code's)
    factory mcp list | test [<name>] | login <name>
    factory mcp add <name> [-e KEY=value]... [--agents a,b] -- <command> [args...]
    factory mcp add <name> --url <url> [-H "Name: value"]... [--agents a,b]
    factory mcp add-json <name|-> '<json>' | remove <name> | enable <name> | disable <name> | agents <name> <a,b>

  Security
    factory sandbox                                      where repository scripts run, and why
    factory credentials [list]                           stored (encrypted) Git tokens
    factory credentials add <https-url-prefix> [--username <u>]   token read hidden from the prompt/stdin
    factory credentials remove <https-url-prefix>
    factory env [list]                                   .env files saved per repository (encrypted)
    factory env set <repo> [--file <path>]               save a repository's .env (else read from stdin); runs get it as .env
    factory env show|remove <repo>                       variable names saved for a repository / forget them
    factory audit [<run-id>] [--limit <n>]               who started, approved, trusted and pushed what

  Setup
    factory config:generate

  Common options
    --env <path>              factory .env (default ./.env)
    --rate-limit-wait <s>     wait before retrying a rate-limited agent (default 30)

  <run> is a run id, or any unique prefix/suffix of one.
  Exit codes for run: 0 ready/committed, 2 needs input, 3 not committed (escalated, no changes, blocked), 1 error.
  Probes: ${PROBE_IDS.join(", ")}`;

async function main(argv: string[]): Promise<number> {
  // `factory mcp …` takes `claude mcp`-style options (-e, -H, -- command); only --env <path> is shared.
  if (argv[0] === "mcp") {
    const rest = [...argv.slice(1)];
    // --env <path> is the factory's .env, but only before "--" (after it, arguments belong to the server).
    const dashDash = rest.includes("--") ? rest.indexOf("--") : rest.length;
    const at = rest.indexOf("--env");
    const envFile = at >= 0 && at < dashDash ? rest.splice(at, 2)[1] : undefined;
    const config = loadConfig(readEnvFile(resolve(envFile ?? ".env")));
    return cmdMcp(await createFactoryPiRuntime(config), rest);
  }
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      env: { type: "string", default: ".env" },
      trials: { type: "string", default: "3" },
      probe: { type: "string" },
      delay: { type: "string", default: "0" },
      "rate-limit-wait": { type: "string", default: "30" },
      repo: { type: "string" },
      branch: { type: "string" },
      task: { type: "string" },
      "task-file": { type: "string" },
      "check-oracles": { type: "boolean" },
      retrieval: { type: "boolean" },
      context: { type: "string" },
      review: { type: "string" },
      "auto-commit": { type: "boolean" },
      subject: { type: "string" },
      body: { type: "string" },
      confirm: { type: "string" },
      archived: { type: "boolean" },
      "all-archived": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      trust: { type: "boolean" },
      username: { type: "string" },
      file: { type: "string" },
      limit: { type: "string", default: "50" },
      since: { type: "string" },
      json: { type: "boolean" },
      pr: { type: "boolean" },
      "to-base": { type: "boolean" },
      draft: { type: "boolean" },
      port: { type: "string", default: "4317" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command ? 0 : 1;
  }

  const envPath = resolve(values.env!);
  const config = loadConfig(readEnvFile(envPath));
  for (const w of config.warnings) console.warn(`WARNING: ${w}\n`);

  const seconds = (name: string, v: string | undefined) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number of seconds`);
    return Math.round(n * 1000);
  };
  const rateLimit = { waitMs: seconds("rate-limit-wait", values["rate-limit-wait"]), retries: 3 };

  switch (command) {
    case "run": {
      if (!values.repo) throw new Error("--repo is required (a git URL or a local path)");
      const task = values["task-file"] ? readFileSync(resolve(values["task-file"]), "utf8") : values.task;
      if (!task?.trim()) throw new Error("--task or --task-file is required");
      const source = existsSync(values.repo) ? resolve(values.repo) : values.repo;
      const rt = await createFactoryPiRuntime(config);
      console.log(`Factory run on ${source} with ${config.llm.provider}/${config.llm.modelId}\n`);
      // In a terminal, typing changes the run while it works: a line is a change request the running agent
      // sees after its current step; a line starting with "!" interrupts that step and restarts it.
      const changes = new ChangeInbox();
      const questions = new QuestionBoard(changes, config.questions);
      const typing = process.stdin.isTTY ? createInterface({ input: process.stdin, terminal: false }) : undefined;
      if (typing) {
        console.log("Type a change and press Enter to send it to the run (start with ! to interrupt the current step).");
        console.log("Answer a question with ?Q2 <option id or your answer>.\n");
        typing.on("line", (line) => {
          const answer = /^\s*\?\s*(Q\d+)\s+(.+)$/i.exec(line);
          if (answer) {
            try {
              const q = questions.answer(answer[1]!.toUpperCase(), { text: answer[2]! }, "cli");
              console.log(`  ❓ ${q.id}: ${q.answer?.outcome === "sent_as_change" ? `sent to the run as change ${q.answer.changeId}` : "confirmed; the run keeps going with it"}`);
            } catch (err) {
              console.log(`  ❓ not answered: ${err instanceof Error ? err.message : String(err)}`);
            }
            return;
          }
          const interrupt = line.trimStart().startsWith("!");
          const text = interrupt ? line.trimStart().slice(1) : line;
          if (!text.trim()) return;
          try {
            changes.submit(text, { mode: interrupt ? "interrupt" : "steer", actor: "cli" });
          } catch (err) {
            console.log(`  ✉ not sent: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
      }
      const result = await runTask({
        changes,
        questions,
        source,
        ...(values.branch ? { baseBranch: values.branch } : {}),
        task,
        rt,
        rateLimit,
        ...(values["auto-commit"] ? { autoCommit: true } : {}),
        ...(values.trust ? { trusted: true } : {}),
        onEvent: (e) => {
          const line = renderEvent(e);
          if (line) console.log(line);
        },
      }).finally(() => typing?.close());
      console.log(renderResult(result));
      return result.status === "committed" || result.status === "awaiting_approval" ? 0 : result.status === "needs_input" ? 2 : result.status === "failed" ? 1 : 3;
    }
    case "answer": {
      const runDir = findRunDir(config.homeDir, positionals[1] ?? "");
      const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")) as RunMeta;
      const summary = JSON.parse(readFileSync(join(runDir, "artifacts", "run_summary.json"), "utf8")) as RunResult;
      const questions = summary.questions ?? [];
      if (summary.status !== "needs_input" || !questions.length) throw new Error(`Run ${meta.runId} is not waiting for answers (status ${summary.status})`);
      const answers = Object.fromEntries(positionals.slice(2).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
      if (!positionals.slice(2).length) {
        for (const q of questions) {
          console.log(`${q.id}: ${q.question}\n${q.context}\n${q.options.map((o) => `   ${o.id}: ${o.label} (${o.tradeoffs})`).join("\n")}\n`);
        }
        console.log(`Answer with: factory answer ${meta.runId} ${questions.map((q) => `${q.id}=<option>`).join(" ")}`);
        return 2;
      }
      const rt = await createFactoryPiRuntime(config);
      const result = await runTask({
        source: meta.source,
        ...(meta.baseBranch ? { baseBranch: meta.baseBranch } : {}),
        task: taskWithAnswers(meta.task, questions, answers),
        rt,
        rateLimit,
        parentRunId: meta.runId,
        ...(meta.trusted ? { trusted: true } : {}),
        onEvent: (e) => {
          const line = renderEvent(e);
          if (line) console.log(line);
        },
      });
      console.log(renderResult(result));
      return result.status === "committed" || result.status === "awaiting_approval" ? 0 : result.status === "needs_input" ? 2 : result.status === "failed" ? 1 : 3;
    }
    case "serve": {
      const rt = await createFactoryPiRuntime(config);
      const manager = new RunManager(rt, { maxConcurrent: Number(process.env.FACTORY_MAX_CONCURRENT_RUNS ?? 2), runDefaults: { rateLimit } });
      const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
      // A stray rejection must not take the server (and every active run) down with it.
      process.on("unhandledRejection", (reason) => console.error("Unhandled rejection (server keeps running):", reason));
      const srv = await startServer({ manager, webDir, port: Number(values.port) });
      console.log(`Software Factory UI: ${srv.url}   (model ${config.llm.provider}/${config.llm.modelId})`);
      if (!existsSync(join(webDir, "index.html"))) console.log("  The UI is not built yet: npm run web:build (the API is available meanwhile).");
      console.log("  Listening on 127.0.0.1 only. Press Ctrl+C to stop.");
      await new Promise<void>((done) => process.once("SIGINT", () => void srv.close().then(done)));
      return 0;
    }
    case "runs":
      return cmdRuns(config.homeDir, !!values.archived);
    case "archive":
      return cmdArchive(config.homeDir, positionals[1], false);
    case "unarchive":
      return cmdArchive(config.homeDir, positionals[1], true);
    case "delete":
      return cmdDelete(config.homeDir, positionals[1], { allArchived: !!values["all-archived"], yes: !!values.yes });
    case "commits":
      return cmdCommits(config.homeDir, positionals.slice(1), { ...(values.subject !== undefined ? { subject: values.subject } : {}), ...(values.body !== undefined ? { body: values.body } : {}) });
    case "approve":
      return cmdApprove(config.homeDir, positionals[1]);
    case "push":
      return cmdPush(config.homeDir, positionals[1], values.confirm, config, values.pr ? { ...(values.draft ? { draft: true } : {}) } : undefined, values["to-base"] ? "base" : "branch");
    case "pr":
      return cmdPullRequest(config, positionals[1], { ...(values.draft ? { draft: true } : {}) });
    case "env":
      return cmdRepoEnv(config, positionals.slice(1), { ...(values.file ? { file: values.file } : {}) });
    case "credentials":
      return cmdCredentials(config, positionals.slice(1), { ...(values.username ? { username: values.username } : {}) });
    case "audit":
      return cmdAudit(config, positionals[1], Number(values.limit));
    case "sandbox":
      return cmdSandbox(config);
    case "stats":
      return cmdStats(config, { ...(values.since ? { sinceDays: Number(values.since) } : {}), ...(values.repo ? { repo: values.repo } : {}), ...(values.json ? { json: true } : {}) });
    case "lessons":
      return cmdLessons(config, positionals.slice(1), values.repo);
    case "eval": {
      const ids = values.task?.split(",").map((s) => s.trim()).filter(Boolean);
      const tasks = loadTasks(EVAL_ROOT, ids);
      if (values.retrieval) {
        console.log("Fixture tasks with gold files:");
        const rows = await contextRecall(EVAL_ROOT, tasks, [8000, 40000]);
        for (const b of [8000, 40000]) {
          for (const s of ["keyword", "map"] as const) {
            const rs = rows.filter((r) => r.budgetChars === b && r.strategy === s);
            if (rs.length) console.log(`  budget ${String(b).padStart(5)}  ${s.padEnd(8)} mean recall ${((rs.reduce((a, r) => a + r.recall, 0) / rs.length) * 100).toFixed(0)}%`);
          }
        }
        console.log("\nThis repository's own source (eval/retrieval/factory-self.json):");
        console.log(summarize(await runRetrievalBenchmark(resolve(EVAL_ROOT, ".."), join(EVAL_ROOT, "retrieval", "factory-self.json"), [8000, 40000])).replace(/^/gm, "  "));
        return 0;
      }
      if (values["check-oracles"]) {
        const checks = await checkOracles(EVAL_ROOT, tasks);
        for (const c of checks) console.log(`  ${c.failsOnBaseline ? "ok " : "BAD"} ${c.id}${c.failsOnBaseline ? "" : " — hidden tests already pass on the untouched fixture"}`);
        return checks.every((c) => c.failsOnBaseline) ? 0 : 1;
      }
      const rt = await createFactoryPiRuntime(config);
      console.log(`Eval: ${tasks.length} task(s) with ${config.llm.provider}/${config.llm.modelId}\n`);
      const strategy = values.context ?? "p2";
      if (strategy !== "p1" && strategy !== "p2") throw new Error("--context must be p1 or p2");
      const report = await runEval(rt, EVAL_ROOT, tasks, {
        rateLimit,
        contextStrategy: strategy,
        ...(values.review === "off" ? { review: "off" as const } : {}),
        onEvent: (t, e) => {
          if (e.type === "stage" || e.type === "warn" || e.type === "rate_limited") {
            const line = renderEvent(e, `  [${t.id}] `);
            if (line) console.log(line);
          }
        },
        onResult: (r) => console.log(`${r.passed ? "PASS" : "FAIL"} ${r.id} (${(r.durationMs / 1000).toFixed(0)}s, ${r.agentCalls} calls) — ${r.reason.split("\n")[0]}\n`),
      });
      console.log(`\nPass rate: ${report.results.filter((r) => r.passed).length}/${report.results.length} (${(report.passRate * 100).toFixed(0)}%)`);
      for (const r of report.results) {
        const shape = r.tier ? `  tier ${r.tier}, ${r.units ?? 0} unit(s)${r.reviewRounds ? `, review ${r.reviewRounds} round(s) ${r.findingsResolved ?? 0} fixed ${r.findingsOpen ?? 0} open` : ""}` : "";
        const recall = r.contextRecall === null ? "" : `  context ${(r.contextRecall * 100).toFixed(0).padStart(3)}%${r.contextMissed ? ` (missed ${r.contextMissed.join(", ")})` : ""}`;
        console.log(`  ${r.passed ? "✓" : "✗"} ${r.id.padEnd(22)} ${r.status.padEnd(18)} ${(r.durationMs / 1000).toFixed(0).padStart(4)}s  ${String(r.inputTokens).padStart(7)} in  ${String(r.outputTokens).padStart(6)} out${shape}${recall}`);
      }
      const withGold = report.results.filter((r) => r.contextRecall !== null);
      if (withGold.length) console.log(`\nMean context recall (${report.contextStrategy}): ${((withGold.reduce((a, r) => a + r.contextRecall!, 0) / withGold.length) * 100).toFixed(0)}%`);
      return report.passRate === 1 ? 0 : 3;
    }
    case "config:generate": {
      const paths = writePiAgentDir(config.homeDir, config.llm);
      console.log(`Config OK (${envPath})`);
      console.log(`  provider  ${config.llm.provider} (${config.llm.api})`);
      console.log(`  base URL  ${config.llm.baseUrl}`);
      console.log(`  model     ${config.llm.modelId}  ctx=${config.llm.contextWindow} max=${config.llm.maxTokens}`);
      console.log(`Wrote ${paths.modelsPath}`);
      console.log(`Wrote ${paths.settingsPath}`);
      return 0;
    }
    case "models:qualify": {
      const trials = Number(values.trials);
      if (!Number.isInteger(trials) || trials < 1) throw new Error("--trials must be a positive integer");
      const probeIds = values.probe?.split(",").map((s) => s.trim()).filter(Boolean);
      const unknown = probeIds?.filter((p) => !PROBE_IDS.includes(p)) ?? [];
      if (unknown.length) throw new Error(`Unknown probe(s): ${unknown.join(", ")}`);

      const delayBetweenTrialsMs = seconds("delay", values.delay);
      const rateLimitWaitMs = rateLimit.waitMs;

      const rt = await createFactoryPiRuntime(config);
      console.log(`Qualifying ${config.llm.provider}/${config.llm.modelId} — ${trials} trial(s) per probe`);
      const profile = await qualifyModel(rt, {
        trials,
        delayBetweenTrialsMs,
        rateLimitWaitMs,
        ...(probeIds ? { probeIds } : {}),
        onProgress: (m) => console.log(m),
      });

      const out = join(config.homeDir, "model_profile.json");
      writeFileSync(out, JSON.stringify(profile, null, 2) + "\n");
      console.log("");
      for (const p of profile.probes) {
        const lost = p.trials.length - p.completedTrials;
        console.log(`  ${p.id.padEnd(18)} ${(p.passRate * 100).toFixed(0).padStart(3)}% of ${p.completedTrials}${lost ? ` (${lost} lost to infra)` : ""}  avg ${(p.avgDurationMs / 1000).toFixed(1)}s  invalid/trial ${p.avgInvalidSubmissions.toFixed(1)}  reasks/trial ${p.avgReasks.toFixed(1)}`);
      }
      console.log(`\nOverall ${(profile.overallPassRate * 100).toFixed(0)}% → ${profile.status.replace("_", " ").toUpperCase()}`);
      for (const r of profile.recommendations) console.log(`  • ${r}`);
      console.log(`Profile written to ${out}`);
      return profile.status === "qualified" ? 0 : profile.status === "inconclusive" ? 3 : 2;
    }
    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof ConfigError || err instanceof EndpointError ? err.message : `Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
