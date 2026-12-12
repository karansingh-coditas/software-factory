/**
 * Factory-owned Pi model runtime. Built once per process (or per run worker) from FactoryConfig.
 *
 * The API key is supplied with setRuntimeApiKey() — it lives in memory only, never in process.env
 * (which tools inherit) and never on disk.
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type FactoryConfig, writePiAgentDir, type PiAgentDirPaths } from "@factory/config";
import { McpRegistry } from "./mcp.ts";

export interface FactoryPiRuntime {
  config: FactoryConfig;
  paths: PiAgentDirPaths;
  modelRuntime: ModelRuntime;
  /** Model for an agent role, honouring LLM_MODEL_ID_<ROLE> overrides. */
  modelFor(role: string): NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  /** Values that must never appear in tool output, logs, or events (MCP secrets are added as they resolve). */
  knownSecrets: readonly string[];
  /** MCP servers the agents may use (see mcp.ts). */
  mcp: McpRegistry;
}

/**
 * Redact these values from now on (tool results, logs, events). Values shorter than 8 characters are
 * skipped: redacting "true" or "5432" would mangle ordinary output without protecting anything.
 */
export function addKnownSecrets(rt: Pick<FactoryPiRuntime, "knownSecrets">, values: Iterable<string>): void {
  const known = rt.knownSecrets as string[];
  for (const v of values) {
    const s = v.trim();
    if (s.length >= 8 && !known.includes(s)) known.push(s);
  }
}

export async function createFactoryPiRuntime(config: FactoryConfig): Promise<FactoryPiRuntime> {
  const paths = writePiAgentDir(config.homeDir, config.llm);
  const modelRuntime = await ModelRuntime.create({
    authPath: paths.authPath,
    modelsPath: paths.modelsPath,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  await modelRuntime.setRuntimeApiKey(config.llm.provider, config.llm.apiKey);

  const modelFor = (role: string) => {
    const id = config.llm.roleModelIds[role.toLowerCase()] ?? config.llm.modelId;
    const model = modelRuntime.getModel(config.llm.provider, id);
    if (!model) throw new Error(`Model "${config.llm.provider}/${id}" not found in generated models.json (${paths.modelsPath})`);
    return model;
  };
  modelFor("default"); // fail fast on a broken config

  const rt: FactoryPiRuntime = { config, paths, modelRuntime, modelFor, knownSecrets: [config.llm.apiKey, ...(config.secretKey ? [config.secretKey] : []), ...(config.git?.token ? [config.git.token] : []), ...(config.reports?.heartbeat ? [config.reports.heartbeat.token] : [])], mcp: undefined as unknown as McpRegistry };
  rt.mcp = new McpRegistry(rt);
  return rt;
}
