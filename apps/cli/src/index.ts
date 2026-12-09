#!/usr/bin/env -S npx tsx
/**
 * `factory` CLI — Phase 0 commands.
 *
 *   factory config:generate            Validate .env and write the factory-owned Pi agent dir
 *   factory models:qualify [--trials N] [--probe id,...]
 *                                      Run the qualification suite against the configured model
 */
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig, readEnvFile, writePiAgentDir } from "@factory/config";
import { createFactoryPiRuntime } from "@factory/pi-runtime";
import { EndpointError, PROBE_IDS, qualifyModel } from "./qualify.ts";

const USAGE = `Usage:
  factory config:generate [--env <path>]
  factory models:qualify  [--env <path>] [--trials <n>] [--probe <id,...>]
                          [--delay <seconds>] [--rate-limit-wait <seconds>]

  --delay             pause between trials (helps with low requests-per-minute quotas)
  --rate-limit-wait   wait before retrying a rate-limited trial (default 30)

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

  switch (command) {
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

      const seconds = (name: string, v: string | undefined) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number of seconds`);
        return Math.round(n * 1000);
      };
      const delayBetweenTrialsMs = seconds("delay", values.delay);
      const rateLimitWaitMs = seconds("rate-limit-wait", values["rate-limit-wait"]);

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
