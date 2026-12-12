/**
 * Test and sign in to an MCP server by running Pi's own `pi mcp list` / `pi mcp login` against the
 * factory's agent directory, so connection checks and OAuth behave exactly as in agent sessions (OAuth
 * tokens land in <agentDir>/mcp-auth.json, where sessions read them).
 *
 * Pi's CLI reads <agentDir>/mcp.json, so the server is written there for the duration of the command
 * only, with every env/header value replaced by a ${VAR} placeholder that the child process receives in
 * its environment: no secret is ever written to disk. Commands are serialised (one shared file).
 */
import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { ResolvedMcpServer } from "@factory/config";
import { redact } from "./redact.ts";
import type { FactoryPiRuntime } from "./runtime.ts";

export interface McpTestResult {
  ok: boolean;
  /** Pi's connection state: "connected", "needs-auth", "failed", ... */
  state: string;
  tools: string[];
  error?: string;
}

let queue: Promise<unknown> = Promise.resolve();
const serialised = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
};

/** Pi's CLI script. The package is ESM-only with no exported package.json, so find it on disk. */
function piCli(): string {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const cli = join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    if (existsSync(cli)) return cli;
    if (dirname(dir) === dir) throw new Error("Cannot find Pi's CLI (@earendil-works/pi-coding-agent); run npm install.");
  }
}

/** Pi mcp.json for one server, secrets as placeholders, plus the env that fills them. */
function projection(server: ResolvedMcpServer): { file: object; env: Record<string, string> } {
  const env: Record<string, string> = {};
  let n = 0;
  const config: Record<string, unknown> = { ...server.config };
  for (const field of ["env", "headers"] as const) {
    const values = config[field] as Record<string, string> | undefined;
    if (!values) continue;
    config[field] = Object.fromEntries(Object.entries(values).map(([k, v]) => {
      if (v.trim().startsWith("!")) return [k, v];
      const ref = `FACTORY_MCP_VALUE_${n++}`;
      env[ref] = v;
      return [k, `\${${ref}}`];
    }));
  }
  return { file: { mcpServers: { [server.name]: config } }, env };
}

function runPi(rt: FactoryPiRuntime, server: ResolvedMcpServer, args: string[], opts: { timeoutMs: number; onOutput?: (text: string) => void }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return serialised(
    () =>
      new Promise((resolve) => {
        const file = join(rt.paths.agentDir, "mcp.json");
        const p = projection(server);
        writeFileSync(file, JSON.stringify(p.file, null, 2), { mode: 0o600 });
        const child = spawn(process.execPath, [piCli(), ...args], {
          env: { ...process.env, ...p.env, PI_CODING_AGENT_DIR: rt.paths.agentDir },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const secrets = [...rt.knownSecrets, ...server.secrets];
        child.stdout.on("data", (b: Buffer) => {
          stdout += b.toString("utf8");
          opts.onOutput?.(redact(b.toString("utf8"), secrets));
        });
        child.stderr.on("data", (b: Buffer) => {
          stderr += b.toString("utf8");
          opts.onOutput?.(redact(b.toString("utf8"), secrets));
        });
        const timer = setTimeout(() => child.kill(), opts.timeoutMs);
        const done = (code: number | null) => {
          clearTimeout(timer);
          rmSync(file, { force: true });
          resolve({ code, stdout: redact(stdout, secrets), stderr: redact(stderr, secrets) });
        };
        child.on("error", (e) => {
          stderr += e.message;
          done(null);
        });
        child.on("close", done);
      }),
  );
}

/** Connect to one server and list its tools (`pi mcp list --json`). */
export async function testMcpServer(rt: FactoryPiRuntime, name: string, timeoutMs = 60_000): Promise<McpTestResult> {
  let server: ResolvedMcpServer;
  try {
    server = rt.mcp.store.resolve(name, rt.config.envVars ?? {});
  } catch (e) {
    return { ok: false, state: "invalid", tools: [], error: (e as Error).message };
  }
  const r = await runPi(rt, server, ["mcp", "list", "--json"], { timeoutMs });
  try {
    const parsed = JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))) as { servers: { name: string; state: string; tools?: string[]; error?: string }[]; errors?: string[] };
    const s = parsed.servers.find((x) => x.name === name);
    if (!s) return { ok: false, state: "invalid", tools: [], error: parsed.errors?.join("; ") || "server not listed" };
    const error = s.error ?? (s.state !== "connected" ? parsed.errors?.join("; ") : undefined);
    return { ok: s.state === "connected", state: s.state, tools: s.tools ?? [], ...(error ? { error } : {}) };
  } catch {
    return { ok: false, state: "failed", tools: [], error: (r.stderr || r.stdout || `pi mcp list exited with ${r.code}`).trim().slice(-800) };
  }
}

/**
 * OAuth sign-in (`pi mcp login`): Pi opens the authorization page in the browser and waits. Resolves
 * with the authorization URL as soon as Pi prints it (for UIs to offer as a link), and `done` when
 * sign-in finished or failed.
 */
export function loginMcpServer(rt: FactoryPiRuntime, name: string, timeoutMs = 300_000): { url: Promise<string | undefined>; done: Promise<{ ok: boolean; output: string }> } {
  let server: ResolvedMcpServer;
  try {
    server = rt.mcp.store.resolve(name, rt.config.envVars ?? {});
  } catch (e) {
    return { url: Promise.resolve(undefined), done: Promise.resolve({ ok: false, output: (e as Error).message }) };
  }
  let foundUrl: (u: string | undefined) => void = () => {};
  const url = new Promise<string | undefined>((r) => (foundUrl = r));
  let seen = "";
  const done = runPi(rt, server, ["mcp", "login", name, "--timeout", String(Math.round(timeoutMs / 1000))], {
    timeoutMs: timeoutMs + 10_000,
    onOutput: (t) => {
      seen += t;
      const m = /https?:\/\/[^\s"'<>]+/.exec(seen);
      if (m) foundUrl(m[0]);
    },
  }).then(
    (r) => {
      foundUrl(undefined);
      return { ok: r.code === 0, output: `${r.stdout}${r.stderr}`.trim().slice(-2000) };
    },
    // Pi could not be started (or its config not written): a failed sign-in, never a rejection.
    (e: unknown) => {
      foundUrl(undefined);
      return { ok: false, output: e instanceof Error ? e.message : String(e) };
    },
  );
  return { url, done };
}
