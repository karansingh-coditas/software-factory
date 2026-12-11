/**
 * MCP servers the factory's agents may use, connected the way Claude Code does it: a standard
 * `mcpServers` JSON file (a local `command`, or a remote `url` with headers / OAuth), plus three factory
 * fields per server:
 *
 *   agents   which agent roles get the server (default: the agents that shape the work)
 *   enabled  false keeps the entry without giving it to any agent
 *   tools    { allow, deny } patterns on the server's tool names (`*` = any characters); destructive
 *            names are denied by default
 *
 * The file lives at FACTORY_MCP_CONFIG, default <FACTORY_HOME>/mcp.json. It is the factory's own: a
 * cloned repository can never add servers (Pi's project trust stays off).
 *
 * Secrets: an `env` or `headers` value is either a `${VAR}` reference (resolved from .env, then the
 * process environment) or a literal, which is stored encrypted (AES-256-GCM, key from
 * FACTORY_SECRET_KEY, bound to server + field) as `enc:v1:...`. Values are only decrypted in memory
 * when an agent session starts, and are added to the redaction list so tool output never shows them.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Agent roles a server can be given to (reviewer covers every review pass). */
export const MCP_AGENT_ROLES = ["triage", "explorer", "planner", "replanner", "implementer", "analyst", "reviewer", "composer"] as const;
export type McpAgentRole = (typeof MCP_AGENT_ROLES)[number];
/** Agents that shape or write the work. */
export const DEFAULT_MCP_AGENTS: McpAgentRole[] = ["triage", "explorer", "planner", "replanner", "implementer"];
/** Tool name patterns never offered unless the server's own `deny` list replaces these. */
export const DEFAULT_MCP_DENY = ["*delete*", "*remove*", "*destroy*", "*drop*", "*truncate*", "*purge*", "*wipe*"];

/** One server as stored: Pi/Claude Code fields plus the factory's. */
export interface McpServerSpec {
  type?: "stdio" | "http" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: Record<string, unknown>;
  timeout?: number;
  protocol?: string;
  description?: string;
  // ── factory fields ──
  agents?: string[];
  enabled?: boolean;
  tools?: { allow?: string[]; deny?: string[] };
}

interface McpFile {
  $schema?: string;
  mcpServers: Record<string, McpServerSpec>;
  /** Per-file salt for secret encryption. */
  factory?: { salt?: string };
}

/** A server's Pi configuration with every secret resolved (memory only). */
export interface ResolvedMcpServer {
  name: string;
  /** Pi's McpServerConfig (no factory fields). */
  config: Record<string, unknown>;
  agents: string[];
  allow: string[];
  deny: string[];
  /** Resolved secret values, for redaction. */
  secrets: string[];
}

export class McpConfigError extends Error {}

const FACTORY_FIELDS = new Set(["agents", "enabled", "tools"]);
const SECRET_FIELDS = ["env", "headers"] as const;
const ENC = "enc:v1:";
export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export const isEncrypted = (v: string) => v.startsWith(ENC);
/**
 * A value that takes its secret from elsewhere, kept as written: it contains a `${VAR}` reference
 * (e.g. "Bearer ${GITHUB_TOKEN}") or is a `!command`. Anything else is a literal secret.
 */
const isReference = (v: string) => /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(v) || v.trim().startsWith("!");

/** Headers that never carry credentials; every other header value is treated as a secret. */
const PLAIN_HEADERS = new Set(["accept", "content-type", "user-agent", "accept-language", "mcp-protocol-version"]);
/**
 * Whether a literal value is a credential and must be stored encrypted: any header except harmless
 * ones, and env vars whose name says so (API_KEY, GITHUB_TOKEN, DB_PASSWORD, ...). Plain settings such
 * as NODE_ENV or a log path stay readable.
 */
export function looksSecret(field: "env" | "headers", key: string): boolean {
  if (field === "headers") return !PLAIN_HEADERS.has(key.toLowerCase());
  return /KEY|TOKEN|SECRET|PASSW|PWD|AUTH|CREDENTIAL|COOKIE|SESSION|(^|_)PAT($|_)/i.test(key);
}

/** Glob match on tool names: `*` matches any characters, case-insensitive. */
export function matchesPattern(name: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(name);
}

/** Whether `role` (e.g. "reviewer-correctness") may use a server given to `agents`. */
export function roleMatches(agents: readonly string[], role: string): boolean {
  const r = role.toLowerCase();
  return agents.some((a) => a === r || a === r.split("-")[0]);
}

export class McpStore {
  constructor(private readonly path: string, private readonly secretKey?: string) {}

  get file(): string {
    return this.path;
  }

  /** Whether literal secrets can be stored (FACTORY_SECRET_KEY is set). */
  get canEncrypt(): boolean {
    return !!this.secretKey && this.secretKey.length >= 16;
  }

  private load(): McpFile {
    if (!existsSync(this.path)) return { mcpServers: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (e) {
      throw new McpConfigError(`${this.path} is not valid JSON: ${(e as Error).message}`);
    }
    const f = parsed as Partial<McpFile>;
    return { ...f, mcpServers: f.mcpServers && typeof f.mcpServers === "object" ? f.mcpServers : {} };
  }

  private save(f: McpFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private key(f: McpFile): Buffer {
    if (!this.canEncrypt) {
      throw new McpConfigError("Set FACTORY_SECRET_KEY (at least 16 characters, e.g. `openssl rand -hex 32`) in .env to store tokens, or use a ${VAR} reference to a variable in .env.");
    }
    f.factory ??= {};
    f.factory.salt ??= randomBytes(16).toString("base64");
    return scryptSync(this.secretKey!, Buffer.from(f.factory.salt, "base64"), 32);
  }

  private encrypt(f: McpFile, server: string, field: string, k: string, value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(f), iv);
    cipher.setAAD(Buffer.from(`${server}\n${field}\n${k}`, "utf8"));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return `${ENC}${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
  }

  private decrypt(f: McpFile, server: string, field: string, k: string, stored: string): string {
    const [iv, tag, data] = stored.slice(ENC.length).split(":");
    try {
      const d = createDecipheriv("aes-256-gcm", this.key(f), Buffer.from(iv!, "base64"));
      d.setAAD(Buffer.from(`${server}\n${field}\n${k}`, "utf8"));
      d.setAuthTag(Buffer.from(tag!, "base64"));
      return Buffer.concat([d.update(Buffer.from(data!, "base64")), d.final()]).toString("utf8");
    } catch (e) {
      if (e instanceof McpConfigError) throw e;
      throw new McpConfigError(`Cannot decrypt ${field}.${k} of MCP server "${server}": FACTORY_SECRET_KEY changed or the file was edited. Set the value again.`);
    }
  }

  /** Every server as stored (secrets still encrypted). */
  list(): { name: string; spec: McpServerSpec }[] {
    return Object.entries(this.load().mcpServers).map(([name, spec]) => ({ name, spec }));
  }

  get(name: string): McpServerSpec | undefined {
    return this.load().mcpServers[name];
  }

  /**
   * Add or replace a server. Literal `env`/`headers` values are encrypted; `${VAR}` and `!command`
   * references are kept as written. A value equal to KEEP_SECRET keeps the stored (encrypted) value.
   */
  put(name: string, spec: McpServerSpec): McpServerSpec {
    if (!NAME_RE.test(name)) throw new McpConfigError("Server names may contain only letters, digits, _ and - (at most 64).");
    const problems = validateSpec(spec);
    if (problems.length) throw new McpConfigError(`MCP server "${name}": ${problems.join("; ")}`);
    const f = this.load();
    const previous = f.mcpServers[name];
    const stored: McpServerSpec = { ...spec };
    for (const field of SECRET_FIELDS) {
      const values = spec[field];
      if (!values) continue;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(values)) {
        if (v === KEEP_SECRET) {
          const old = previous?.[field]?.[k];
          if (old === undefined) throw new McpConfigError(`MCP server "${name}": ${field}.${k} has no stored value to keep; enter it again.`);
          out[k] = old;
        } else if (isEncrypted(v) || isReference(v) || v === "" || !looksSecret(field, k)) out[k] = v;
        else out[k] = this.encrypt(f, name, field, k, v);
      }
      stored[field] = out;
    }
    f.mcpServers[name] = stored;
    this.save(f);
    return stored;
  }

  /** Change only the factory fields of a server. */
  patch(name: string, change: Pick<McpServerSpec, "agents" | "enabled" | "tools">): McpServerSpec {
    const f = this.load();
    const cur = f.mcpServers[name];
    if (!cur) throw new McpConfigError(`No MCP server "${name}"`);
    const next = { ...cur, ...change };
    const problems = validateSpec(next);
    if (problems.length) throw new McpConfigError(`MCP server "${name}": ${problems.join("; ")}`);
    f.mcpServers[name] = next;
    this.save(f);
    return next;
  }

  remove(name: string): boolean {
    const f = this.load();
    if (!f.mcpServers[name]) return false;
    delete f.mcpServers[name];
    this.save(f);
    return true;
  }

  /**
   * Add servers from pasted JSON: a Claude Code / Cursor / Pi `{ "mcpServers": { ... } }` object, or a
   * single entry when `name` is given. Literal secrets are encrypted like put().
   */
  importJson(text: string, name?: string): string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new McpConfigError(`Not valid JSON: ${(e as Error).message}`);
    }
    const obj = parsed as Record<string, unknown>;
    const servers: Record<string, unknown> =
      obj && typeof obj.mcpServers === "object" && obj.mcpServers ? (obj.mcpServers as Record<string, unknown>)
      : name ? { [name]: obj }
      : (() => { throw new McpConfigError('Paste an object with "mcpServers", or give the server a name.'); })();
    const names = Object.keys(servers);
    if (!names.length) throw new McpConfigError("No servers in the pasted JSON.");
    // Validate everything before writing anything.
    for (const n of names) {
      if (!NAME_RE.test(n)) throw new McpConfigError(`Server name "${n}": only letters, digits, _ and - are allowed.`);
      const problems = validateSpec(servers[n] as McpServerSpec);
      if (problems.length) throw new McpConfigError(`MCP server "${n}": ${problems.join("; ")}`);
    }
    for (const n of names) this.put(n, servers[n] as McpServerSpec);
    return names;
  }

  /**
   * Every enabled server with its secrets resolved, for agent sessions. `vars` are the .env values for
   * `${VAR}` references (the process environment is the fallback). A server that cannot be resolved
   * is reported in `errors` and left out; the others still work.
   */
  resolveAll(vars: Record<string, string>): { servers: ResolvedMcpServer[]; errors: string[] } {
    const f = this.load();
    const servers: ResolvedMcpServer[] = [];
    const errors: string[] = [];
    for (const [name, spec] of Object.entries(f.mcpServers)) {
      if (spec.enabled === false) continue;
      try {
        servers.push(this.resolveOne(f, name, spec, vars));
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    return { servers, errors };
  }

  resolve(name: string, vars: Record<string, string>): ResolvedMcpServer {
    const f = this.load();
    const spec = f.mcpServers[name];
    if (!spec) throw new McpConfigError(`No MCP server "${name}"`);
    return this.resolveOne(f, name, spec, vars);
  }

  private resolveOne(f: McpFile, name: string, spec: McpServerSpec, vars: Record<string, string>): ResolvedMcpServer {
    const secrets: string[] = [];
    const config: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec)) if (!FACTORY_FIELDS.has(k)) config[k] = v;
    for (const field of SECRET_FIELDS) {
      const values = spec[field];
      if (!values) continue;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(values)) {
        let value = v;
        if (isEncrypted(v)) {
          value = this.decrypt(f, name, field, k, v);
          secrets.push(value);
        } else if (!v.trim().startsWith("!")) {
          value = v.replace(VAR_RE, (_m, ref: string) => {
            const r = vars[ref] ?? process.env[ref];
            if (r === undefined || r === "") throw new McpConfigError(`MCP server "${name}": ${field}.${k} uses \${${ref}}, which is not set in .env`);
            secrets.push(r);
            return r;
          });
        }
        out[k] = value;
      }
      config[field] = out;
    }
    return {
      name,
      config,
      agents: spec.agents ?? DEFAULT_MCP_AGENTS,
      allow: spec.tools?.allow?.length ? spec.tools.allow : ["*"],
      deny: spec.tools?.deny ?? DEFAULT_MCP_DENY,
      secrets: secrets.filter((s) => s.length >= 4),
    };
  }
}

/** Value that means "keep the stored secret" in put() (the UI never receives stored secrets). */
export const KEEP_SECRET = "__factory_keep__";

export function validateSpec(spec: McpServerSpec | undefined): string[] {
  const p: string[] = [];
  if (!spec || typeof spec !== "object") return ["the entry must be an object"];
  const hasCommand = typeof spec.command === "string" && spec.command.trim() !== "";
  const hasUrl = typeof spec.url === "string" && spec.url.trim() !== "";
  if (hasCommand === hasUrl) p.push('give either "command" (local server) or "url" (remote server)');
  if (hasUrl && !/^https?:\/\//.test(spec.url!)) p.push("url must start with http:// or https://");
  if ((spec as { type?: string }).type === "sse") p.push("the legacy SSE transport is not supported; most servers offer streamable HTTP at /mcp");
  if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some((a) => typeof a !== "string"))) p.push("args must be a list of strings");
  for (const field of SECRET_FIELDS) {
    const v = spec[field];
    if (v !== undefined && (typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string"))) p.push(`${field} must map names to strings`);
  }
  if (spec.agents !== undefined) {
    if (!Array.isArray(spec.agents)) p.push("agents must be a list");
    else {
      const unknown = spec.agents.filter((a) => !(MCP_AGENT_ROLES as readonly string[]).includes(a));
      if (unknown.length) p.push(`unknown agents ${unknown.join(", ")} (valid: ${MCP_AGENT_ROLES.join(", ")})`);
    }
  }
  if (spec.tools !== undefined) {
    const t = spec.tools;
    for (const k of ["allow", "deny"] as const) {
      if (t[k] !== undefined && (!Array.isArray(t[k]) || t[k]!.some((x) => typeof x !== "string" || !x.trim()))) p.push(`tools.${k} must be a list of name patterns`);
    }
  }
  return p;
}

/** A server's settings as the UI and CLI show them: secrets masked, references shown. */
export function maskSpec(spec: McpServerSpec): McpServerSpec {
  const out: McpServerSpec = { ...spec };
  for (const field of SECRET_FIELDS) {
    const v = spec[field];
    if (v) out[field] = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isEncrypted(x) ? "••••••" : x]));
  }
  return out;
}
