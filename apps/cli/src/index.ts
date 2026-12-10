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
import { runTask } from "@factory/orchestrator";
import { checkOracles, contextRecall, loadTasks, runEval } from "./eval.ts";
import { runRetrievalBenchmark, summarize } from "./retrieval.ts";
import { EndpointError, PROBE_IDS, qualifyModel } from "./qualify.ts";
import { renderEvent, renderResult } from "./render.ts";

const EVAL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../eval");

const USAGE = `Usage:
  factory run --repo <url|path> (--task "<text>" | --task-file <path>) [--env <path>]
  factory eval [--task <id,...>] [--context p1|p2] [--check-oracles] [--retrieval] [--env <path>]

  --context p1|p2     context strategy for A/B comparison (default p2: repo map + Explorer)
  --review off        skip review/correction (A/B comparison of what review adds)
  --retrieval         deterministic retrieval benchmark (no LLM): keyword vs map recall of gold files
  factory config:generate [--env <path>]
  factory models:qualify  [--env <path>] [--trials <n>] [--probe <id,...>]
                          [--delay <seconds>] [--rate-limit-wait <seconds>]

  --delay             pause between trials (helps with low requests-per-minute quotas)
  --rate-limit-wait   wait before retrying a rate-limited trial (default 30)

  --rate-limit-wait   also applies to run/eval: wait before retrying a rate-limited agent

run never pushes: it commits on a new factory/* branch in its own clone under .factory/runs/.
Exit codes for run: 0 committed, 2 needs input, 3 not committed (checks failing / no changes / blocked), 1 error.
Exit codes for models:qualify: 0 qualified, 2 not qualified, 3 inconclusive (rate limits / outages)

Probes: ${PROBE_IDS.join(", ")}`;

async function main(argv: string[]): Promise<number> {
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
      task: { type: "string" },
      "task-file": { type: "string" },
      "check-oracles": { type: "boolean" },
      retrieval: { type: "boolean" },
      context: { type: "string" },
      review: { type: "string" },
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
      const result = await runTask({
        source,
        task,
        rt,
        rateLimit,
        onEvent: (e) => {
          const line = renderEvent(e);
          if (line) console.log(line);
        },
      });
      console.log(renderResult(result));
      return result.status === "committed" ? 0 : result.status === "needs_input" ? 2 : result.status === "failed" ? 1 : 3;
    }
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
