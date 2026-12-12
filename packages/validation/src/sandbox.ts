/**
 * Sandboxes for the repository's OWN scripts (installs, builds, tests) — untrusted code (BLUEPRINT §14.2).
 *
 *   container: Docker/Podman. Workspace + tool dir are the only mounts; no network while checking;
 *              read-only root, no capabilities, no-new-privileges, CPU/memory/pid limits. Host files,
 *              the factory's .env, SSH keys and credential stores are simply not there.
 *   host:      NOT isolated: scripts run as your user. Hardening still applies: a throwaway HOME/APPDATA
 *              (hides ~/.ssh, ~/.gitconfig, ~/.npmrc tokens, CLI tokens), no global/system git config
 *              (no credential helpers), no interactive prompts, scrubbed environment. A determined
 *              malicious script can still read files your user can read — hence the trust gate.
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { SecurityConfig } from "@factory/config";
import type { DiscoveredCommand } from "@factory/repo-intel";
import { scrubbedEnv } from "./env.ts";

type RunnableCommand = Pick<DiscoveredCommand, "kind" | "command"> & Partial<Pick<DiscoveredCommand, "cwd" | "env" | "stack">>;

export type Phase = "install" | "check";

/** What actually gets spawned for a command. */
export interface PreparedCommand {
  /** Run through a shell (host) … */
  shell?: string;
  /** … or as an executable with arguments (container engine), no shell involved. */
  file?: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Extra cleanup on timeout or abort (e.g. kill the container, which outlives its CLI process). */
  onTimeout?: () => void;
}

export interface Sandbox {
  kind: "host" | "container";
  /** One line for logs and the UI, e.g. "docker (isolated)" or "host (NOT isolated)". */
  describe: string;
  /** Workspace and tool dir as the repository's commands see them (differs inside containers). */
  paths: { workspace: string; toolDir: string; platform: "win32" | "linux" | "darwin" };
  prepare(cmd: RunnableCommand, ctx: { workspace: string; toolDir: string; phase: Phase }): PreparedCommand;
}

// ── Host ────────────────────────────────────────────────────────────────────

/**
 * Host execution with hardening. `isolatedHome` is a per-run directory used as HOME/USERPROFILE/APPDATA,
 * so dotfile credentials (.ssh, .gitconfig, .npmrc, gh/aws/gcloud configs) are out of reach by path.
 */
export function hostSandbox(opts: { isolatedHome: string; workspace: string; toolDir: string }): Sandbox {
  mkdirSync(opts.isolatedHome, { recursive: true });
  const emptyGitConfig = join(opts.isolatedHome, ".gitconfig-empty");
  writeFileSync(emptyGitConfig, "");
  return {
    kind: "host",
    describe: "host (NOT isolated: repository scripts run as your user, with hardening)",
    paths: { workspace: opts.workspace, toolDir: opts.toolDir, platform: process.platform as "win32" | "linux" | "darwin" },
    prepare(cmd, ctx) {
      return {
        shell: cmd.command,
        cwd: cmd.cwd ? join(ctx.workspace, cmd.cwd) : ctx.workspace,
        env: { ...hardenedHostEnv(opts.isolatedHome, emptyGitConfig), ...cmd.env },
      };
    },
  };
}

export function hardenedHostEnv(isolatedHome: string, emptyGitConfig: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = scrubbedEnv(base);
  return {
    ...env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    // APPDATA holds per-user tool credentials on Windows (gh, npm global config, …). Caches live in
    // LOCALAPPDATA, which stays, so installs remain fast.
    APPDATA: join(isolatedHome, "AppData"),
    XDG_CONFIG_HOME: join(isolatedHome, ".config"),
    // No global/system git config → no credential helpers, no url rewrites, no hooks paths.
    GIT_CONFIG_GLOBAL: emptyGitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    // uv keeps its managed Python interpreters under APPDATA (Windows) / ~/.local/share: keep using
    // them instead of re-downloading. Interpreters, not credentials.
    UV_PYTHON_INSTALL_DIR: base.UV_PYTHON_INSTALL_DIR ?? defaultUvPythonDir(base),
    // Download caches only (public packages, no credentials): point at the user's real ones, which are
    // already warm, since HOME/USERPROFILE are throwaway. Never pruned by the factory.
    npm_config_cache: base.npm_config_cache ?? defaultCacheDirs(base).npm,
    UV_CACHE_DIR: base.UV_CACHE_DIR ?? defaultCacheDirs(base).uv,
    PIP_CACHE_DIR: base.PIP_CACHE_DIR ?? defaultCacheDirs(base).pip,
  };
}

function defaultCacheDirs(base: NodeJS.ProcessEnv): { npm: string; uv: string; pip: string } {
  if (process.platform === "win32") {
    const local = base.LOCALAPPDATA ?? join(base.USERPROFILE ?? "", "AppData", "Local");
    return { npm: join(local, "npm-cache"), uv: join(local, "uv", "cache"), pip: join(local, "pip", "Cache") };
  }
  const home = base.HOME ?? "";
  const cache = base.XDG_CACHE_HOME ?? join(home, ".cache");
  return { npm: join(home, ".npm"), uv: join(cache, "uv"), pip: join(cache, "pip") };
}

function defaultUvPythonDir(base: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return join(base.APPDATA ?? join(base.USERPROFILE ?? "", "AppData", "Roaming"), "uv", "python");
  return join(base.XDG_DATA_HOME ?? join(base.HOME ?? "", ".local", "share"), "uv", "python");
}

// ── Container ───────────────────────────────────────────────────────────────

export const CONTAINER_WORKSPACE = "/workspace";
export const CONTAINER_TOOLS = "/tools";

/** Is a container engine usable right now? Returns its name, or undefined. */
export async function detectContainerEngine(preferred?: "docker" | "podman"): Promise<"docker" | "podman" | undefined> {
  const engines: ("docker" | "podman")[] = preferred ? [preferred] : ["docker", "podman"];
  for (const engine of engines) {
    const ok = await new Promise<boolean>((resolve) =>
      execFile(engine, ["version", "--format", "{{.Server.Version}}"], { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(!err && stdout.trim().length > 0)),
    );
    if (ok) return engine;
  }
  return undefined;
}

export interface ContainerOptions {
  engine: "docker" | "podman";
  security: SecurityConfig;
  /** Prefix for container names, so a timed-out container can be killed by name. */
  namePrefix: string;
}

/** Build the engine arguments for one command. Exported for tests (no engine needed). */
export function containerArgs(cmd: RunnableCommand, ctx: { workspace: string; toolDir: string; phase: Phase }, o: ContainerOptions, name: string): string[] {
  const s = o.security;
  const image = s.images[cmd.stack ?? "default"] ?? s.images.default!;
  const workdir = cmd.cwd ? `${CONTAINER_WORKSPACE}/${cmd.cwd}` : CONTAINER_WORKSPACE;
  const env: Record<string, string> = {
    CI: "true",
    HOME: "/tmp/home",
    NO_COLOR: "1",
    npm_config_cache: `${CONTAINER_TOOLS}/cache/npm`,
    npm_config_update_notifier: "false",
    UV_CACHE_DIR: `${CONTAINER_TOOLS}/cache/uv`,
    PIP_CACHE_DIR: `${CONTAINER_TOOLS}/cache/pip`,
    GOCACHE: `${CONTAINER_TOOLS}/cache/go`,
    GOMODCACHE: `${CONTAINER_TOOLS}/cache/gomod`,
    CARGO_HOME: `${CONTAINER_TOOLS}/cache/cargo`,
    PYTHONDONTWRITEBYTECODE: "1",
    ...cmd.env,
  };
  return [
    "run", "--rm", "--init",
    "--name", name,
    // Checks never need the network; installs need package registries.
    "--network", ctx.phase === "install" ? "bridge" : "none",
    "--cpus", s.cpus,
    "--memory", s.memory,
    "--pids-limit", String(s.pidsLimit),
    "--security-opt", "no-new-privileges",
    "--cap-drop", "ALL",
    "--read-only",
    "--tmpfs", "/tmp:rw,exec,size=2g",
    ...(s.containerUser ? ["--user", s.containerUser] : []),
    "-v", `${ctx.workspace}:${CONTAINER_WORKSPACE}`,
    "-v", `${ctx.toolDir}:${CONTAINER_TOOLS}`,
    "-w", workdir,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image,
    "sh", "-lc", `mkdir -p "$HOME" && ${cmd.command}`,
  ];
}

export function containerSandbox(o: ContainerOptions): Sandbox {
  return {
    kind: "container",
    describe: `${o.engine} (isolated: no network during checks, only the workspace mounted)`,
    paths: { workspace: CONTAINER_WORKSPACE, toolDir: CONTAINER_TOOLS, platform: "linux" },
    prepare(cmd, ctx) {
      mkdirSync(ctx.toolDir, { recursive: true });
      const name = `${o.namePrefix}-${randomBytes(4).toString("hex")}`;
      return {
        file: o.engine,
        args: containerArgs(cmd, ctx, o, name),
        cwd: ctx.workspace,
        // The engine CLI itself needs only a minimal environment (none of the factory's secrets).
        env: scrubbedEnv(),
        onTimeout: () => execFile(o.engine, ["kill", name], { windowsHide: true }, () => {}),
      };
    },
  };
}

/** True when `source` starts with one of the trusted prefixes (case-insensitive, slash-agnostic). */
export function isTrustedSource(source: string, prefixes: readonly string[]): boolean {
  const norm = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const src = norm(source);
  return prefixes.some((p) => {
    const pre = norm(p);
    return pre.length > 0 && (src === pre || src.startsWith(`${pre}/`) || (/[:@]$/.test(pre) && src.startsWith(pre)));
  });
}
