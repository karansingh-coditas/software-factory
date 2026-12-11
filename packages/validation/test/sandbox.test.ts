import { mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_IMAGES, loadConfig, type SecurityConfig } from "@factory/config";
import { containerArgs, hardenedHostEnv, hostSandbox, isTrustedSource, passed, runCommand } from "@factory/validation";
import { chooseSandbox, SandboxRefused } from "@factory/orchestrator";

const security: SecurityConfig = { sandbox: "auto", images: DEFAULT_SANDBOX_IMAGES, cpus: "2", memory: "4g", pidsLimit: 1024, untrusted: "refuse", trustedSources: [] };
const ctx = (phase: "install" | "check") => ({ workspace: "/runs/r1/workspace", toolDir: "/runs/r1/tools", phase });
const opt = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("container sandbox arguments", () => {
  it("isolates checks: no network, read-only root, no capabilities, limits, only workspace + tools mounted", () => {
    const a = containerArgs({ kind: "test", command: "npm test", cwd: "web", stack: "node" }, ctx("check"), { engine: "docker", security, namePrefix: "f" }, "f-1");
    expect(opt(a, "--network")).toBe("none");
    expect(a).toContain("--read-only");
    expect(opt(a, "--cap-drop")).toBe("ALL");
    expect(opt(a, "--security-opt")).toBe("no-new-privileges");
    expect(opt(a, "--memory")).toBe("4g");
    expect(opt(a, "--pids-limit")).toBe("1024");
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    expect(mounts).toEqual(["/runs/r1/workspace:/workspace", "/runs/r1/tools:/tools"]);
    expect(opt(a, "-w")).toBe("/workspace/web");
    expect(a).toContain(DEFAULT_SANDBOX_IMAGES.node);
    expect(a.at(-1)).toContain("npm test");
  });

  it("allows the network only while installing, and picks the image by stack", () => {
    const a = containerArgs({ kind: "install", command: "uv sync --frozen", stack: "uv" }, ctx("install"), { engine: "podman", security, namePrefix: "f" }, "f-2");
    expect(opt(a, "--network")).toBe("bridge");
    expect(a).toContain(DEFAULT_SANDBOX_IMAGES.uv);
  });

  it("passes no host environment into the container (only explicit, non-secret variables)", () => {
    process.env.SF_TEST_SECRET = "sk-should-not-leak";
    try {
      const a = containerArgs({ kind: "test", command: "pytest", env: { UV_PROJECT_ENVIRONMENT: "/tools/venv-root" } }, ctx("check"), { engine: "docker", security, namePrefix: "f" }, "f-3");
      const envs = a.flatMap((x, i) => (x === "-e" ? [a[i + 1]!] : []));
      expect(envs).toContain("UV_PROJECT_ENVIRONMENT=/tools/venv-root");
      expect(envs.join(" ")).not.toContain("sk-should-not-leak");
      expect(envs.every((e) => !/^(PATH|USERPROFILE|APPDATA)=/.test(e))).toBe(true);
    } finally {
      delete process.env.SF_TEST_SECRET;
    }
  });
});

describe("hardened host sandbox", () => {
  it("replaces HOME/APPDATA, disables global git config and prompts, drops secrets", () => {
    const env = hardenedHostEnv("/iso/home", "/iso/home/.gitconfig-empty", { PATH: "/bin", HOME: homedir(), LLM_API_KEY: "sk-x", GITHUB_TOKEN: "ghp_x", APPDATA: "C:/Users/me/AppData/Roaming" });
    expect(env.HOME).toBe("/iso/home");
    expect(env.USERPROFILE).toBe("/iso/home");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/iso/home/.gitconfig-empty");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });

  it("keeps the user's own package caches under a throwaway HOME", () => {
    const win = process.platform === "win32";
    const base: NodeJS.ProcessEnv = win ? { LOCALAPPDATA: "C:\\L", USERPROFILE: "C:\\U" } : { HOME: "/u" };
    const env = hardenedHostEnv("/iso/home", "/iso/home/.gitconfig-empty", base);
    if (win) {
      expect(env.npm_config_cache).toBe(join("C:\\L", "npm-cache"));
      expect(env.UV_CACHE_DIR).toBe(join("C:\\L", "uv", "cache"));
      expect(env.PIP_CACHE_DIR).toBe(join("C:\\L", "pip", "Cache"));
    } else {
      expect(env.npm_config_cache).toBe(join("/u", ".npm"));
      expect(env.UV_CACHE_DIR).toBe(join("/u", ".cache", "uv"));
      expect(env.PIP_CACHE_DIR).toBe(join("/u", ".cache", "pip"));
      const xdg = hardenedHostEnv("/iso/home", "/g", { HOME: "/u", XDG_CACHE_HOME: "/x" });
      expect(xdg.UV_CACHE_DIR).toBe(join("/x", "uv"));
      expect(xdg.PIP_CACHE_DIR).toBe(join("/x", "pip"));
    }
    const explicit = hardenedHostEnv("/iso/home", "/g", { ...base, npm_config_cache: "/c/npm", UV_CACHE_DIR: "/c/uv", PIP_CACHE_DIR: "/c/pip" });
    expect(explicit.npm_config_cache).toBe("/c/npm");
    expect(explicit.UV_CACHE_DIR).toBe("/c/uv");
    expect(explicit.PIP_CACHE_DIR).toBe("/c/pip");
  });

  it("runs commands with that environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-sb-"));
    const sb = hostSandbox({ isolatedHome: join(dir, "home"), workspace: dir, toolDir: join(dir, "tools") });
    const r = await runCommand({ kind: "test", command: `node -e "console.log('HOME=' + require('os').homedir())"`, source: "t" }, { cwd: dir, timeoutMs: 30_000, sandbox: sb, logPath: join(dir, "out.log") });
    expect(passed(r)).toBe(true);
    expect(readFileSync(join(dir, "out.log"), "utf8")).toContain(`HOME=${join(dir, "home")}`);
  });
});

describe("trust gate", () => {
  const runDir = mkdtempSync(join(tmpdir(), "sf-trust-"));
  const choose = (source: string, extra: Partial<SecurityConfig> = {}, o: { trusted?: boolean; engine?: "docker" | null } = {}) =>
    chooseSandbox({ source, security: { ...security, ...extra }, runDir, runId: "r1", engine: o.engine ?? null, ...(o.trusted ? { trusted: true } : {}) });

  it("refuses an untrusted remote source on the host", async () => {
    await expect(choose("https://github.com/stranger/repo.git")).rejects.toBeInstanceOf(SandboxRefused);
  });
  it("allows it when the user vouches for it, or it matches a trusted prefix, or policy allows", async () => {
    expect((await choose("https://github.com/stranger/repo.git", {}, { trusted: true })).sandbox.kind).toBe("host");
    expect((await choose("https://github.com/my-org/repo.git", { trustedSources: ["https://github.com/my-org"] })).trustReason).toMatch(/FACTORY_TRUSTED_SOURCES/);
    expect((await choose("https://github.com/stranger/repo.git", { untrusted: "allow" })).trusted).toBe(false);
  });
  it("treats local paths as trusted, and isolates anything in a container when an engine exists", async () => {
    expect((await choose("C:\\code\\repo")).trusted).toBe(true);
    expect((await choose("/home/me/repo")).trusted).toBe(true);
    const c = await choose("https://github.com/stranger/repo.git", {}, { engine: "docker" });
    expect(c.sandbox.kind).toBe("container");
    expect(c.trusted).toBe(false);
  });
  it("refuses when containers are required but missing", async () => {
    await expect(choose("C:\\code\\repo", { sandbox: "container" })).rejects.toThrow(/no working Docker or Podman/);
  });
  it("matches trusted prefixes on path boundaries only", () => {
    expect(isTrustedSource("https://github.com/my-org/repo", ["https://github.com/my-org"])).toBe(true);
    expect(isTrustedSource("https://github.com/my-org-evil/repo", ["https://github.com/my-org"])).toBe(false);
    expect(isTrustedSource("git@github.com:my-org/repo.git", ["git@github.com:my-org"])).toBe(true);
  });
});

describe("security config", () => {
  it("defaults to host sandbox and refusing untrusted repos; parses overrides", () => {
    const base = { LLM_BASE_URL: "http://x", LLM_API_KEY: "k", LLM_MODEL_ID: "m" };
    expect(loadConfig(base).security).toMatchObject({ sandbox: "host", untrusted: "refuse", trustedSources: [] });
    const c = loadConfig({ ...base, FACTORY_SANDBOX: "container", FACTORY_TRUSTED_SOURCES: "https://github.com/a/, https://gitlab.com/b", FACTORY_SANDBOX_IMAGE_NODE: "node:20", FACTORY_SANDBOX_MEMORY: "8g" }).security;
    expect(c).toMatchObject({ sandbox: "container", trustedSources: ["https://github.com/a/", "https://gitlab.com/b"], memory: "8g" });
    expect(c.images.node).toBe("node:20");
    expect(() => loadConfig({ ...base, FACTORY_SANDBOX: "vm" })).toThrow(/FACTORY_SANDBOX/);
  });
});
