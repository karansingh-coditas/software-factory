import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildModelsJson, ConfigError, loadConfig, readEnvFile, writePiAgentDir } from "../src/index.ts";

const baseEnv = {
  LLM_BASE_URL: "https://infer.example.com/v1/",
  LLM_API_KEY: "sk-secret-123",
  LLM_MODEL_ID: "qwen2.5-coder-32b",
};

describe("loadConfig", () => {
  it("applies defaults and normalises baseUrl", () => {
    const { llm } = loadConfig(baseEnv);
    expect(llm).toMatchObject({
      provider: "software-factory",
      api: "openai-completions",
      baseUrl: "https://infer.example.com/v1",
      contextWindow: 32768,
      maxTokens: 8192,
      reasoning: false,
      constrainedSampling: "prefer",
    });
  });

  it("reports every problem at once", () => {
    try {
      loadConfig({ LLM_API: "bogus", LLM_MAX_TOKENS: "99999", LLM_CONTEXT_WINDOW: "1000" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as ConfigError).problems.join("\n");
      expect(msg).toMatch(/LLM_BASE_URL is required/);
      expect(msg).toMatch(/LLM_API_KEY is required/);
      expect(msg).toMatch(/LLM_MODEL_ID is required/);
      expect(msg).toMatch(/LLM_API must be one of/);
      expect(msg).toMatch(/must be smaller than LLM_CONTEXT_WINDOW/);
    }
  });

  it("collects role overrides and compat flags", () => {
    const { llm } = loadConfig({
      ...baseEnv,
      LLM_MODEL_ID_REVIEWER: "bigger-model",
      LLM_COMPAT_MAX_TOKENS_FIELD: "max_tokens",
      LLM_COMPAT_SUPPORTS_DEVELOPER_ROLE: "false",
    });
    expect(llm.roleModelIds).toEqual({ reviewer: "bigger-model" });
    expect(llm.compat).toEqual({ maxTokensField: "max_tokens", supportsDeveloperRole: false });
  });
});

describe("compat presets", () => {
  const gemini = { ...baseEnv, LLM_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai/" };
  it("disables the `store` field for Gemini's OpenAI-compatible endpoint", () => {
    expect(loadConfig(gemini).llm.compat).toEqual({ supportsStore: false });
  });
  it("lets an explicit LLM_COMPAT_* value win over the preset", () => {
    expect(loadConfig({ ...gemini, LLM_COMPAT_SUPPORTS_STORE: "true" }).llm.compat).toEqual({ supportsStore: true });
  });
  it("leaves other endpoints untouched", () => {
    expect(loadConfig(baseEnv).llm.compat).toEqual({});
  });
  it("warns that Gemini through the OpenAI layer breaks multi-turn tool use, and not for the native API", () => {
    expect(loadConfig(gemini).warnings.join(" ")).toMatch(/thought signatures[\s\S]*LLM_API=google-generative-ai/);
    const native = loadConfig({ ...gemini, LLM_API: "google-generative-ai", LLM_BASE_URL: "https://generativelanguage.googleapis.com/v1beta" });
    expect(native.warnings).toEqual([]);
    expect(native.llm.compat).toEqual({}); // the openai-completions preset does not apply
  });
});

describe("readEnvFile", () => {
  it("does not mutate process.env and lets process env override the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-env-"));
    const file = join(dir, ".env");
    writeFileSync(file, "LLM_MODEL_ID=from-file\nLLM_API_KEY=file-key\nUNRELATED=x\n");
    const env = readEnvFile(file, { LLM_MODEL_ID: "from-process", PATH: "/bin" });
    expect(env.LLM_MODEL_ID).toBe("from-process");
    expect(env.LLM_API_KEY).toBe("file-key");
    expect(env.PATH).toBeUndefined();
    expect(process.env.LLM_API_KEY).toBeUndefined();
  });
});

describe("Pi config generation", () => {
  it("never writes the API key to disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-pi-"));
    const cfg = loadConfig({ ...baseEnv, LLM_TEMPERATURE: "0.2" });
    const paths = writePiAgentDir(dir, cfg.llm);
    const models = readFileSync(paths.modelsPath, "utf8");
    const settings = readFileSync(paths.settingsPath, "utf8");
    expect(models).not.toContain("sk-secret-123");
    expect(settings).not.toContain("sk-secret-123");
    expect(JSON.parse(models).providers["software-factory"].apiKey).toBe("$LLM_API_KEY");
    expect(JSON.parse(settings)).toMatchObject({ defaultProjectTrust: "never", defaultTools: [] });
  });

  it("includes per-role models once each", () => {
    const { llm } = loadConfig({ ...baseEnv, LLM_MODEL_ID_REVIEWER: "m2", LLM_MODEL_ID_PLANNER: "m2" });
    const ids = buildModelsJson(llm).providers["software-factory"]!.models.map((m) => m.id);
    expect(ids).toEqual(["qwen2.5-coder-32b", "m2"]);
  });
});

describe("git access for private repositories", () => {
  it("is absent unless a token or SSH key is set", () => {
    expect(loadConfig(baseEnv).git).toBeUndefined();
  });

  it("reads a token with GitHub defaults, and custom hosts", () => {
    expect(loadConfig({ ...baseEnv, FACTORY_GIT_TOKEN: " ghp_abc " }).git).toEqual({ token: "ghp_abc", username: "x-access-token", tokenHosts: ["github.com"] });
    const git = loadConfig({ ...baseEnv, FACTORY_GIT_TOKEN: "t", FACTORY_GIT_USERNAME: "oauth2", FACTORY_GIT_TOKEN_HOSTS: "GitLab.example.com, github.com" }).git;
    expect(git).toMatchObject({ username: "oauth2", tokenHosts: ["gitlab.example.com", "github.com"] });
    expect(() => loadConfig({ ...baseEnv, FACTORY_GIT_TOKEN: "t", FACTORY_GIT_TOKEN_HOSTS: "https://github.com/" })).toThrow(/FACTORY_GIT_TOKEN_HOSTS/);
  });

  it("resolves the SSH key (relative to the .env folder) and checks that it exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-ssh-"));
    writeFileSync(join(dir, "id_test"), "key");
    writeFileSync(join(dir, "known"), "");
    const git = loadConfig({ ...baseEnv, FACTORY_GIT_SSH_KEY: "id_test", FACTORY_GIT_SSH_KNOWN_HOSTS: join(dir, "known") }, dir).git;
    expect(git).toMatchObject({ sshKey: join(dir, "id_test"), sshKnownHosts: join(dir, "known") });
    expect(git?.token).toBeUndefined();
    expect(() => loadConfig({ ...baseEnv, FACTORY_GIT_SSH_KEY: "missing_key" }, dir)).toThrow(/FACTORY_GIT_SSH_KEY: no file/);
  });
});

describe("factory floor heartbeats", () => {
  it("are on only with both the URL and the token", () => {
    expect(loadConfig(baseEnv).reports.heartbeat).toBeUndefined();
    expect(loadConfig({ ...baseEnv, FACTORY_FLOOR_URL: "https://floor.example.com/v1/events", FACTORY_FLOOR_TOKEN: " ft_x " }).reports.heartbeat).toEqual({ url: "https://floor.example.com/v1/events", token: "ft_x" });
    expect(() => loadConfig({ ...baseEnv, FACTORY_FLOOR_URL: "https://floor.example.com/v1/events" })).toThrow(/both FACTORY_FLOOR_URL and FACTORY_FLOOR_TOKEN/);
    expect(() => loadConfig({ ...baseEnv, FACTORY_FLOOR_URL: "floor.example.com", FACTORY_FLOOR_TOKEN: "t" })).toThrow(/FACTORY_FLOOR_URL must start with/);
  });
});
