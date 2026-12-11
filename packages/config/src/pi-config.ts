import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmConfig } from "./env.ts";

/** Name of the env var Pi interpolates for the key in models.json (used only by the `pi` CLI for debugging). */
export const API_KEY_ENV_REF = "$LLM_API_KEY";

export interface PiModelEntry {
  id: string;
  name: string;
  reasoning: boolean;
  input: ["text"];
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  samplingParams?: { temperature: number };
}

export interface PiModelsJson {
  $schema: string;
  providers: Record<string, {
    baseUrl: string;
    api: string;
    apiKey: string;
    compat?: Record<string, unknown>;
    models: PiModelEntry[];
  }>;
}

/** All distinct model ids the factory uses: the default plus any per-role overrides. */
export function modelIds(llm: LlmConfig): string[] {
  return [...new Set([llm.modelId, ...Object.values(llm.roleModelIds)])];
}

/**
 * Build Pi's models.json from config.
 *
 * Pi only interpolates `$VAR` in apiKey/header values, so baseUrl and model ids are written literally.
 * The key itself is NEVER written: we reference `$LLM_API_KEY`, and the factory runtime supplies the real
 * key in memory via ModelRuntime.setRuntimeApiKey().
 */
export function buildModelsJson(llm: LlmConfig): PiModelsJson {
  const models = modelIds(llm).map((id): PiModelEntry => ({
    id,
    name: id === llm.modelId ? "Software Factory Model" : `Software Factory Model (${id})`,
    reasoning: llm.reasoning,
    input: ["text"],
    contextWindow: llm.contextWindow,
    maxTokens: llm.maxTokens,
    cost: { input: llm.prices.input, output: llm.prices.output, cacheRead: llm.prices.cacheRead, cacheWrite: llm.prices.cacheWrite },
    ...(llm.temperature !== undefined ? { samplingParams: { temperature: llm.temperature } } : {}),
  }));
  return {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      [llm.provider]: {
        baseUrl: llm.baseUrl,
        api: llm.api,
        apiKey: API_KEY_ENV_REF,
        ...(Object.keys(llm.compat).length ? { compat: llm.compat } : {}),
        models,
      },
    },
  };
}

/** Pi settings for the factory-owned agent dir. Repos are never trusted; the factory owns tools and prompts. */
export function buildSettingsJson(llm: LlmConfig) {
  return {
    defaultProvider: llm.provider,
    defaultModel: llm.modelId,
    defaultThinkingLevel: llm.reasoning ? "medium" : "off",
    defaultProjectTrust: "never",
    defaultTools: [] as string[],
    compaction: {
      enabled: true,
      reserveTokens: Math.min(16384, Math.floor(llm.contextWindow / 4)),
      keepRecentTokens: Math.min(20000, Math.floor(llm.contextWindow / 4)),
    },
    retry: { enabled: llm.retry.maxRetries > 0, maxRetries: llm.retry.maxRetries, baseDelayMs: llm.retry.baseDelayMs },
  };
}

export interface PiAgentDirPaths {
  agentDir: string;
  modelsPath: string;
  settingsPath: string;
  authPath: string;
}

export function piAgentDirPaths(homeDir: string): PiAgentDirPaths {
  const agentDir = join(homeDir, "pi-agent");
  return {
    agentDir,
    modelsPath: join(agentDir, "models.json"),
    settingsPath: join(agentDir, "settings.json"),
    authPath: join(agentDir, "auth.json"),
  };
}

/** Write models.json and settings.json into the factory-owned Pi agent dir. Contains no secrets. */
export function writePiAgentDir(homeDir: string, llm: LlmConfig): PiAgentDirPaths {
  const paths = piAgentDirPaths(homeDir);
  mkdirSync(paths.agentDir, { recursive: true });
  writeFileSync(paths.modelsPath, JSON.stringify(buildModelsJson(llm), null, 2) + "\n");
  writeFileSync(paths.settingsPath, JSON.stringify(buildSettingsJson(llm), null, 2) + "\n");
  return paths;
}
