import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parse } from "dotenv";

/** Supported Pi API compatibility modes for a custom provider. */
export const SUPPORTED_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export type LlmApi = (typeof SUPPORTED_APIS)[number];

export type ConstrainedSamplingMode = "prefer" | "require" | "off";

export interface LlmConfig {
  provider: string;
  api: LlmApi;
  baseUrl: string;
  /** Secret. Never written to disk; handed to Pi in memory only. */
  apiKey: string;
  modelId: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  temperature: number | undefined;
  constrainedSampling: ConstrainedSamplingMode;
  /** Per-role model id overrides, from LLM_MODEL_ID_<ROLE>. Keys are lower-case role names. */
  roleModelIds: Record<string, string>;
  /** Per-role tool-call budget overrides, from FACTORY_MAX_TOOL_CALLS_<ROLE>. Keys are lower-case role names. */
  toolBudgets: Record<string, number>;
  /** Raw provider compat flags from LLM_COMPAT_<FLAG>=value (camelCased flag names). */
  compat: Record<string, string | boolean | number>;
  /** Pi agent-level retry for transient failures (exponential backoff). */
  retry: { maxRetries: number; baseDelayMs: number };
  /**
   * USD per million tokens (LLM_PRICE_INPUT, _OUTPUT, _CACHE_READ, _CACHE_WRITE), used for run cost.
   * `set` is false when no price was configured (cost is then unknown unless the provider reports it).
   */
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number; set: boolean };
}

/** Periodic run status reports. */
export interface ReportsConfig {
  /** Minutes between reports while a run works (FACTORY_REPORT_EVERY_MIN, default 3; 0 = only the final one). */
  everyMinutes: number;
  /** Team name in the report header (FACTORY_TEAM); the repository name when unset. */
  team?: string;
  /**
   * Factory floor endpoint each report is also sent to as a heartbeat (FACTORY_FLOOR_URL, e.g.
   * https://host/v1/events) with `Authorization: Bearer FACTORY_FLOOR_TOKEN`. Absent: no heartbeats.
   * The token is a secret: memory only, redacted from output.
   */
  heartbeat?: { url: string; token: string };
}

export interface SecurityConfig {
  /**
   * Where the repository's own scripts (installs, builds, tests) run:
   * "host" (default) runs them as your user in a hardened environment (not isolated);
   * "container" requires Docker/Podman; "auto" uses a container when an engine is available,
   * otherwise the host. "auto"/"container" are opt-in (slow on Windows).
   */
  sandbox: "auto" | "container" | "host";
  containerEngine?: "docker" | "podman";
  /** Image per project stack (node, python, uv, go, rust, java) plus "default". */
  images: Record<string, string>;
  cpus: string;
  memory: string;
  pidsLimit: number;
  /** User to run as inside containers (e.g. "1000:1000"); engine default when unset. */
  containerUser?: string;
  /** Without container isolation: "refuse" repositories that are not marked trusted, or "allow" them. */
  untrusted: "refuse" | "allow";
  /** Sources trusted without asking: path or URL prefixes (case-insensitive). */
  trustedSources: string[];
}

/**
 * Git access for private repositories when the host's own git is not signed in. Either (or both):
 * an HTTPS token (GitHub/GitLab personal access token) or an SSH private key. Memory only, like the LLM key.
 */
export interface GitConfig {
  /** HTTPS token (FACTORY_GIT_TOKEN), sent only to `tokenHosts`. */
  token?: string;
  /** Username paired with the token (FACTORY_GIT_USERNAME; default "x-access-token", which GitHub accepts). */
  username: string;
  /** Hosts the token may be sent to (FACTORY_GIT_TOKEN_HOSTS; default github.com). Lower-case. */
  tokenHosts: string[];
  /** Absolute path of the SSH private key for git@host:… / ssh:// remotes (FACTORY_GIT_SSH_KEY). */
  sshKey?: string;
  /**
   * known_hosts file to verify SSH hosts against (FACTORY_GIT_SSH_KNOWN_HOSTS): hosts must already be in it.
   * Unset: the factory keeps its own known_hosts and trusts a host's key on first use.
   */
  sshKnownHosts?: string;
}

export interface FactoryConfig {
  llm: LlmConfig;
  security: SecurityConfig;
  reports: ReportsConfig;
  /** Non-blocking questions agents may ask (FACTORY_QUESTIONS_PER_STEP / _PER_RUN; 0 turns asking off). */
  questions: { perStep: number; perRun: number };
  /** MCP servers file (FACTORY_MCP_CONFIG, default <FACTORY_HOME>/mcp.json); see mcp.ts. */
  mcpConfigPath: string;
  /**
   * Values from .env, for `${VAR}` references in the MCP config only. Memory only, like the LLM key;
   * never put into process.env (agent tools inherit it).
   */
  envVars: Record<string, string>;
  /** Non-fatal configuration concerns, shown to the user. */
  warnings: string[];
  /** Root directory for factory state (generated Pi agent dir, runs, caches). */
  homeDir: string;
  /** Encrypts stored Git credentials (FACTORY_SECRET_KEY). Memory only, like the LLM key. */
  secretKey?: string;
  /** Token / SSH key for private repositories, from .env (absent when neither is set). */
  git?: GitConfig;
}

export const DEFAULT_SANDBOX_IMAGES: Record<string, string> = {
  node: "node:22-bookworm-slim",
  python: "python:3.12-slim-bookworm",
  uv: "ghcr.io/astral-sh/uv:python3.12-bookworm-slim",
  go: "golang:1.23-bookworm",
  rust: "rust:1-slim-bookworm",
  java: "maven:3-eclipse-temurin-21",
  gradle: "gradle:8-jdk21",
  dotnet: "mcr.microsoft.com/dotnet/sdk:8.0",
  default: "node:22-bookworm-slim",
};

function loadSecurity(env: Record<string, string>, problems: string[]): SecurityConfig {
  const sandbox = (env.FACTORY_SANDBOX?.trim() || "host") as SecurityConfig["sandbox"];
  if (!["auto", "container", "host"].includes(sandbox)) problems.push("FACTORY_SANDBOX must be auto, container or host");
  const engine = env.FACTORY_CONTAINER_ENGINE?.trim() as SecurityConfig["containerEngine"] | undefined;
  if (engine && !["docker", "podman"].includes(engine)) problems.push("FACTORY_CONTAINER_ENGINE must be docker or podman");
  const untrusted = (env.FACTORY_UNTRUSTED?.trim() || "refuse") as SecurityConfig["untrusted"];
  if (!["refuse", "allow"].includes(untrusted)) problems.push("FACTORY_UNTRUSTED must be refuse or allow");
  const images = { ...DEFAULT_SANDBOX_IMAGES };
  for (const [k, v] of Object.entries(env)) {
    const stack = /^FACTORY_SANDBOX_IMAGE_([A-Z]+)$/.exec(k)?.[1];
    if (stack && v.trim()) images[stack.toLowerCase()] = v.trim();
  }
  const pids = Number(env.FACTORY_SANDBOX_PIDS?.trim() || 1024);
  if (!Number.isInteger(pids) || pids < 64) problems.push("FACTORY_SANDBOX_PIDS must be an integer >= 64");
  return {
    sandbox,
    ...(engine ? { containerEngine: engine } : {}),
    images,
    cpus: env.FACTORY_SANDBOX_CPUS?.trim() || "2",
    memory: env.FACTORY_SANDBOX_MEMORY?.trim() || "4g",
    pidsLimit: pids,
    ...(env.FACTORY_SANDBOX_USER?.trim() ? { containerUser: env.FACTORY_SANDBOX_USER.trim() } : {}),
    untrusted,
    trustedSources: (env.FACTORY_TRUSTED_SOURCES ?? "").split(/[;,]/).map((s) => s.trim()).filter(Boolean),
  };
}

/** `~/x`, relative (to the .env's folder) or absolute → absolute. */
function expandPath(p: string, cwd: string): string {
  const home = p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? homedir() + p.slice(1) : p;
  return isAbsolute(home) ? home : resolve(cwd, home);
}

function loadGit(env: Record<string, string>, cwd: string, problems: string[]): GitConfig | undefined {
  const token = env.FACTORY_GIT_TOKEN?.trim();
  const rawKey = env.FACTORY_GIT_SSH_KEY?.trim();
  if (!token && !rawKey) return undefined;
  const tokenHosts = (env.FACTORY_GIT_TOKEN_HOSTS?.trim() || "github.com").split(/[;,\s]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (tokenHosts.some((h) => !/^[a-z0-9.-]+(:\d+)?$/.test(h))) problems.push("FACTORY_GIT_TOKEN_HOSTS must be host names, e.g. github.com,gitlab.example.com");
  const username = env.FACTORY_GIT_USERNAME?.trim() || "x-access-token";
  const git: GitConfig = { username, tokenHosts, ...(token ? { token } : {}) };
  if (rawKey) {
    const sshKey = expandPath(rawKey, cwd);
    if (!existsSync(sshKey)) problems.push(`FACTORY_GIT_SSH_KEY: no file at ${sshKey}`);
    // The path ends up inside GIT_SSH_COMMAND, which git runs through a shell.
    if (/["$`]/.test(sshKey)) problems.push("FACTORY_GIT_SSH_KEY must not contain \", $ or ` characters");
    git.sshKey = sshKey;
    const rawKnown = env.FACTORY_GIT_SSH_KNOWN_HOSTS?.trim();
    if (rawKnown) {
      const known = expandPath(rawKnown, cwd);
      if (!existsSync(known)) problems.push(`FACTORY_GIT_SSH_KNOWN_HOSTS: no file at ${known}`);
      if (/["$`]/.test(known)) problems.push("FACTORY_GIT_SSH_KNOWN_HOSTS must not contain \", $ or ` characters");
      git.sshKnownHosts = known;
    }
  }
  return git;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid factory configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Read the factory .env WITHOUT mutating process.env.
 *
 * Keeping secrets out of process.env matters: anything an agent tool spawns inherits process.env.
 * Values already present in process.env take precedence (so CI / containers can inject them).
 */
export function readEnvFile(path: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const fromFile = existsSync(path) ? parse(readFileSync(path)) : {};
  const merged: Record<string, string> = { ...fromFile };
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && (k.startsWith("LLM_") || k.startsWith("FACTORY_"))) merged[k] = v;
  }
  return merged;
}

/**
 * Compat defaults for OpenAI-compatible endpoints that diverge from OpenAI's API.
 * Each entry exists because a real endpoint rejected Pi's default request shape.
 */
export const COMPAT_PRESETS: { name: string; api: LlmApi; match: RegExp; compat: Record<string, string | boolean | number> }[] = [
  // Google's OpenAI-compatible Gemini endpoint 400s on the `store` field: 'Unknown name "store"'.
  { name: "gemini-openai", api: "openai-completions", match: /generativelanguage\.googleapis\.com/, compat: { supportsStore: false } },
];

const camel = (s: string) => s.toLowerCase().replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function parseScalar(v: string): string | boolean | number {
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

export function loadConfig(env: Record<string, string>, cwd = process.cwd()): FactoryConfig {
  const problems: string[] = [];
  const req = (k: string) => {
    const v = env[k]?.trim();
    if (!v) problems.push(`${k} is required`);
    return v ?? "";
  };
  const int = (k: string, def: number, min = 1) => {
    const raw = env[k]?.trim();
    if (!raw) return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${k} must be an integer >= ${min} (got "${raw}")`);
      return def;
    }
    return n;
  };

  const provider = env.LLM_PROVIDER?.trim() || "software-factory";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) problems.push(`LLM_PROVIDER must be lower-case kebab-case (got "${provider}")`);

  const api = (env.LLM_API?.trim() || "openai-completions") as LlmApi;
  if (!SUPPORTED_APIS.includes(api)) problems.push(`LLM_API must be one of ${SUPPORTED_APIS.join(", ")} (got "${api}")`);

  const baseUrl = req("LLM_BASE_URL");
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) problems.push(`LLM_BASE_URL must start with http:// or https://`);

  const apiKey = req("LLM_API_KEY");
  const modelId = req("LLM_MODEL_ID");
  const contextWindow = int("LLM_CONTEXT_WINDOW", 32768);
  const maxTokens = int("LLM_MAX_TOKENS", 8192);
  if (maxTokens >= contextWindow) problems.push(`LLM_MAX_TOKENS (${maxTokens}) must be smaller than LLM_CONTEXT_WINDOW (${contextWindow})`);

  const reasoningRaw = env.LLM_REASONING?.trim() || "false";
  if (reasoningRaw !== "true" && reasoningRaw !== "false") problems.push(`LLM_REASONING must be true or false`);

  let temperature: number | undefined;
  const tRaw = env.LLM_TEMPERATURE?.trim();
  if (tRaw) {
    temperature = Number(tRaw);
    if (Number.isNaN(temperature) || temperature < 0 || temperature > 2) problems.push(`LLM_TEMPERATURE must be between 0 and 2`);
  }

  const cs = (env.LLM_CONSTRAINED_SAMPLING?.trim() || "prefer") as ConstrainedSamplingMode;
  if (!["prefer", "require", "off"].includes(cs)) problems.push(`LLM_CONSTRAINED_SAMPLING must be prefer, require or off`);

  const roleModelIds: Record<string, string> = {};
  const toolBudgets: Record<string, number> = {};
  const compat: Record<string, string | boolean | number> = {};
  for (const [k, v] of Object.entries(env)) {
    const role = /^LLM_MODEL_ID_([A-Z_]+)$/.exec(k)?.[1];
    if (role && v.trim()) roleModelIds[role.toLowerCase()] = v.trim();
    const budgetRole = /^FACTORY_MAX_TOOL_CALLS_([A-Z_]+)$/.exec(k)?.[1];
    if (budgetRole && v.trim()) {
      const n = Number(v.trim());
      if (!Number.isInteger(n) || n < 1) problems.push(`${k} must be a whole number of tool calls (1 or more)`);
      else toolBudgets[budgetRole.toLowerCase()] = n;
    }
    const flag = /^LLM_COMPAT_([A-Z0-9_]+)$/.exec(k)?.[1];
    if (flag && v.trim()) compat[camel(flag)] = parseScalar(v.trim());
  }

  const retry = { maxRetries: int("LLM_RETRY_MAX", 3, 0), baseDelayMs: int("LLM_RETRY_BASE_DELAY_MS", 2000) };
  /** A non-negative decimal setting. */
  const amount = (k: string, def: number) => {
    const raw = env[k]?.trim();
    if (!raw) return def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      problems.push(`${k} must be a number >= 0 (got "${raw}")`);
      return def;
    }
    return n;
  };
  const priceKeys = ["LLM_PRICE_INPUT", "LLM_PRICE_OUTPUT", "LLM_PRICE_CACHE_READ", "LLM_PRICE_CACHE_WRITE"];
  const prices = {
    input: amount("LLM_PRICE_INPUT", 0),
    output: amount("LLM_PRICE_OUTPUT", 0),
    cacheRead: amount("LLM_PRICE_CACHE_READ", 0),
    cacheWrite: amount("LLM_PRICE_CACHE_WRITE", 0),
    set: priceKeys.some((k) => !!env[k]?.trim()),
  };
  const floorUrl = env.FACTORY_FLOOR_URL?.trim();
  const floorToken = env.FACTORY_FLOOR_TOKEN?.trim();
  if (floorUrl && !/^https?:\/\//.test(floorUrl)) problems.push("FACTORY_FLOOR_URL must start with http:// or https://");
  if (!!floorUrl !== !!floorToken) problems.push("Set both FACTORY_FLOOR_URL and FACTORY_FLOOR_TOKEN to send heartbeats (or neither)");
  const reports: ReportsConfig = {
    everyMinutes: amount("FACTORY_REPORT_EVERY_MIN", 3),
    ...(env.FACTORY_TEAM?.trim() ? { team: env.FACTORY_TEAM.trim() } : {}),
    ...(floorUrl && floorToken ? { heartbeat: { url: floorUrl, token: floorToken } } : {}),
  };
  const security = loadSecurity(env, problems);
  const git = loadGit(env, cwd, problems);

  if (problems.length) throw new ConfigError(problems);

  const warnings: string[] = [];
  if (api !== "google-generative-ai" && /generativelanguage\.googleapis\.com/.test(baseUrl)) {
    warnings.push(
      "Gemini via its OpenAI-compatible endpoint drops tool-call thought signatures, which Gemini 3 models require on " +
        "every multi-turn tool conversation (400 'missing a thought_signature'). Use the native API instead: " +
        "LLM_API=google-generative-ai and LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta",
    );
  }

  // Known endpoint quirks fill in compat flags the user did not set explicitly.
  for (const preset of COMPAT_PRESETS) {
    if (api === preset.api && preset.match.test(baseUrl)) {
      for (const [k, v] of Object.entries(preset.compat)) if (!(k in compat)) compat[k] = v;
    }
  }

  return {
    llm: {
      provider, api, baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, modelId, contextWindow, maxTokens,
      reasoning: reasoningRaw === "true", temperature, constrainedSampling: cs, roleModelIds, toolBudgets, compat, retry, prices,
    },
    security,
    reports,
    questions: { perStep: int("FACTORY_QUESTIONS_PER_STEP", 2, 0), perRun: int("FACTORY_QUESTIONS_PER_RUN", 8, 0) },
    warnings,
    homeDir: env.FACTORY_HOME?.trim() || `${cwd}/.factory`,
    mcpConfigPath: env.FACTORY_MCP_CONFIG?.trim() || `${env.FACTORY_HOME?.trim() || `${cwd}/.factory`}/mcp.json`,
    envVars: Object.fromEntries(Object.entries(env).filter(([k]) => k !== "LLM_API_KEY" && k !== "FACTORY_SECRET_KEY")),
    ...(env.FACTORY_SECRET_KEY?.trim() ? { secretKey: env.FACTORY_SECRET_KEY.trim() } : {}),
    ...(git ? { git } : {}),
  };
}
