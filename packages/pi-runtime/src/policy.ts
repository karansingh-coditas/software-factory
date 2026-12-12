/**
 * Deterministic tool-call policy (BLUEPRINT §14.3). Pure functions, so they are unit-testable
 * without Pi. The guard extension (guard.ts) applies them to every tool call.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface ToolPolicy {
  /** Absolute path of the repository workspace. Every file access must stay inside it. */
  workspaceDir: string;
  /** Tools this agent may call. Anything else is blocked even if Pi exposes it. */
  /** Tool names; entries with `*` are patterns (used for MCP tools, `mcp__<server>__*`). */
  allowedTools: readonly string[];
  /** Patterns that are never allowed, checked first (denied MCP tools). */
  deniedTools?: readonly string[];
  /** Workspace-relative glob-ish prefixes that may not be written unless listed in writeExceptions. */
  protectedWritePaths: readonly string[];
  /** Explicit exceptions to protectedWritePaths (e.g. the plan scopes a CI change). */
  writeExceptions: readonly string[];
}

export type PolicyDecision = { allow: true } | { allow: false; reason: string };

export const DEFAULT_PROTECTED_WRITE_PATHS = [
  ".env",
  ".github/workflows/",
  ".gitlab-ci.yml",
  ".pi/",
  ".npmrc",
  ".pypirc",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const;

const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** Shell commands agents may never run, regardless of allowlists. Checked on normalised text. */
const DENIED_COMMANDS: { pattern: RegExp; reason: string }[] = [
  { pattern: /\bgit\s+(push|remote|config|credential|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--|filter-branch|update-ref)\b/, reason: "Git state is managed by the factory, not by agents" },
  { pattern: /\b(curl|wget|nc|ncat|ssh|scp|sftp|rsync|ftp|telnet)\b/, reason: "Network tools are not available to agents" },
  { pattern: /\b(sudo|su|doas|chown|chmod\s+[0-7]*7)\b/, reason: "Privilege changes are not allowed" },
  { pattern: /\b(npm|pnpm|yarn)\s+(publish|login|adduser|token)\b|\btwine\s+upload\b|\bcargo\s+publish\b/, reason: "Publishing packages is not allowed" },
  { pattern: /(^|[\s;&|])(printenv|env)(\s|$)|\$\{?LLM_|\$env:/i, reason: "Reading the environment is not allowed" },
  { pattern: /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\.\.)/, reason: "Recursive deletion outside the workspace is not allowed" },
];

/** Workspace-relative path with forward slashes, or null if it escapes the workspace. */
export function workspaceRelative(workspaceDir: string, p: string): string | null {
  const root = canonical(resolve(workspaceDir));
  const target = canonical(isAbsolute(p) ? resolve(p) : resolve(workspaceDir, p));
  const rel = relative(root, target);
  if (rel === "") return "";
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/**
 * Resolve symlinks on the longest existing prefix, so a symlink inside the workspace pointing outside
 * is caught even when the final file does not exist yet (write to a new file through a linked dir).
 */
function canonical(abs: string): string {
  let existing = abs;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return abs;
    tail.unshift(existing.slice(parent.length).replace(/^[\\/]/, ""));
    existing = parent;
  }
  const real = realpathSync.native(existing);
  return tail.length ? resolve(real, ...tail) : real;
}

/**
 * A real .env file (".env", ".env.local", ".env.production", at any depth, any case). Its values are for
 * the repository's scripts only; templates (.env.example / .sample / .template / .dist) hold no secrets.
 */
export function isSecretEnvFile(rel: string): boolean {
  const name = (rel.split("/").at(-1) ?? "").toLowerCase();
  return /^\.env(\..+)?$/.test(name) && !/\.(example|sample|template|dist)$/.test(name);
}

function matchesPrefix(rel: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => (p.endsWith("/") ? rel === p.slice(0, -1) || rel.startsWith(p) : rel === p || rel.startsWith(`${p}.`) || rel.startsWith(`${p}/`)));
}

export function checkToolCall(policy: ToolPolicy, toolName: string, input: Record<string, unknown>): PolicyDecision {
  if (policy.deniedTools?.some((p) => globMatch(toolName, p))) {
    return { allow: false, reason: `Tool "${toolName}" is not allowed for this agent (denied by the MCP server's tool settings).` };
  }
  if (!policy.allowedTools.some((t) => t === toolName || (t.includes("*") && globMatch(toolName, t)))) {
    return { allow: false, reason: `Tool "${toolName}" is not available to this agent.` };
  }

  if (PATH_TOOLS.has(toolName)) {
    const raw = typeof input.path === "string" && input.path.length > 0 ? input.path : ".";
    const rel = workspaceRelative(policy.workspaceDir, raw);
    if (rel === null) return { allow: false, reason: `Path "${raw}" is outside the repository workspace.` };
    if (rel === ".git" || rel.startsWith(".git/")) return { allow: false, reason: "The .git directory is managed by the factory." };
    if (isSecretEnvFile(rel)) {
      return { allow: false, reason: `"${rel}" holds the repository's secrets; agents cannot read or change it. See .env.example (or the code) for the variable names.` };
    }
    if (WRITE_TOOLS.has(toolName) && matchesPrefix(rel, policy.protectedWritePaths) && !matchesPrefix(rel, policy.writeExceptions)) {
      return { allow: false, reason: `"${rel}" is a protected file; it is not in this task's scope.` };
    }
  }

  if (SHELL_TOOLS.has(toolName)) {
    const command = typeof input.command === "string" ? input.command : "";
    const normalised = command.replace(/\s+/g, " ").trim();
    for (const { pattern, reason } of DENIED_COMMANDS) {
      if (pattern.test(normalised)) return { allow: false, reason: `${reason}.` };
    }
  }

  return { allow: true };
}

/** `*` matches any characters (case-insensitive); everything else is literal. */
export function globMatch(name: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(name);
}
