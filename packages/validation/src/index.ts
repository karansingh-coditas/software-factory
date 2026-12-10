/**
 * Validation (BLUEPRINT §9), P1 subset: run discovered checks with a scrubbed environment and timeouts,
 * compare against the pre-change baseline at command level, and run deterministic diff hygiene checks.
 * Test-ID-level comparison (JUnit/TAP/pytest parsers) arrives in P3.
 *
 * NOTE: these commands are the repository's own scripts, i.e. untrusted code — the same trust a CI runner
 * extends. Container isolation for them is P6 work.
 */
import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "@factory/pi-runtime";
import type { CommandKind, DiscoveredCommand } from "@factory/repo-intel";

/** Environment variables a build/test command plausibly needs. Everything else (tokens, keys) is dropped. */
const ENV_ALLOWLIST = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "SystemDrive",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "CommonProgramFiles", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "OS", "LANG", "LC_ALL", "TERM", "SHELL", "USER", "USERNAME", "LOGNAME",
  "NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "PYENV_ROOT", "GOPATH", "GOROOT", "JAVA_HOME", "CARGO_HOME", "RUSTUP_HOME",
];

export function scrubbedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOWLIST) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0", npm_config_fund: "false", npm_config_audit: "false", PYTHONDONTWRITEBYTECODE: "1" };
}

/** A command to run: discovered checks carry an id and a working directory; ad-hoc ones need not. */
export type RunnableCommand = Pick<DiscoveredCommand, "kind" | "command" | "source"> & Partial<Pick<DiscoveredCommand, "id" | "cwd" | "env">>;

export interface CommandResult {
  /** The check id ("test", "backend:test"); equals kind for ad-hoc commands. */
  id: string;
  kind: CommandKind;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Last part of combined output, redacted. */
  outputTail: string;
  logPath?: string;
}

export const passed = (r: CommandResult) => r.exitCode === 0 && !r.timedOut;

function killTree(pid: number) {
  if (process.platform === "win32") execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  logPath?: string;
  knownSecrets?: readonly string[];
  tailChars?: number;
}

export function runCommand(cmd: RunnableCommand, opts: RunOptions): Promise<CommandResult> {
  const started = Date.now();
  const tailMax = opts.tailChars ?? 6000;
  return new Promise((resolve) => {
    const child = spawn(cmd.command, {
      cwd: cmd.cwd ? join(opts.cwd, cmd.cwd) : opts.cwd,
      env: { ...scrubbedEnv(), ...cmd.env },
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (opts.logPath) mkdirSync(join(opts.logPath, ".."), { recursive: true });
    const log = opts.logPath ? createWriteStream(opts.logPath) : undefined;
    let tail = "";
    const onData = (b: Buffer) => {
      const s = b.toString("utf8");
      log?.write(redact(s, opts.knownSecrets ?? []));
      tail = (tail + s).slice(-tailMax * 2);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, opts.timeoutMs);
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      log?.end();
      resolve({
        id: cmd.id ?? cmd.kind,
        kind: cmd.kind,
        command: cmd.command,
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        outputTail: redact(tail.slice(-tailMax), opts.knownSecrets ?? []),
        ...(opts.logPath ? { logPath: opts.logPath } : {}),
      });
    };
    child.on("error", (e) => {
      tail += `\n[spawn error] ${e.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export interface CheckRun {
  results: CommandResult[];
}

/** Run checks sequentially in a stable order (build before tests). */
export async function runChecks(commands: DiscoveredCommand[], opts: Omit<RunOptions, "logPath"> & { logDir?: string; label: string }): Promise<CheckRun> {
  const order: CommandKind[] = ["build", "typecheck", "lint", "test"];
  const results: CommandResult[] = [];
  // Every project's checks, grouped by kind so builds run before tests.
  const sorted = commands.filter((c) => c.kind !== "install").sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.id.localeCompare(b.id));
  for (const cmd of sorted) {
    const logName = `${opts.label}-${cmd.id.replace(/[^\w.-]+/g, "_")}.log`;
    results.push(await runCommand(cmd, { ...opts, ...(opts.logDir ? { logPath: join(opts.logDir, logName) } : {}) }));
  }
  return { results };
}

export interface CheckComparison {
  id: string;
  kind: CommandKind;
  command: string;
  baseline: "pass" | "fail" | "absent";
  now: "pass" | "fail";
  verdict: "ok" | "new_failure" | "fixed" | "still_failing";
}

export interface ValidationVerdict {
  comparisons: CheckComparison[];
  newFailures: CheckComparison[];
  ok: boolean;
}

/** Command-level baseline comparison: only checks that passed before and fail now count against the change. */
export function compareToBaseline(baseline: CheckRun, now: CheckRun): ValidationVerdict {
  const comparisons = now.results.map((r): CheckComparison => {
    const b = baseline.results.find((x) => x.id === r.id);
    const base = b ? (passed(b) ? "pass" : "fail") : "absent";
    const cur = passed(r) ? "pass" : "fail";
    const verdict = cur === "pass" ? (base === "fail" ? "fixed" : "ok") : base === "fail" ? "still_failing" : "new_failure";
    return { id: r.id, kind: r.kind, command: r.command, baseline: base, now: cur, verdict };
  });
  const newFailures = comparisons.filter((c) => c.verdict === "new_failure");
  return { comparisons, newFailures, ok: newFailures.length === 0 };
}

export interface HygieneFinding {
  rule: "secret" | "deleted_test" | "conflict_marker" | "large_file";
  file: string;
  detail: string;
}

/** Deterministic checks over the staged unified diff (BLUEPRINT §9.1 L3, P1 subset). */
export function checkDiffHygiene(patch: string, files: { status: string; path: string }[], opts: { knownSecrets?: readonly string[]; isTestFile: (p: string) => boolean }): HygieneFinding[] {
  const findings: HygieneFinding[] = [];
  let current = "";
  for (const line of patch.split("\n")) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      current = header[1]!;
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    if (redact(added, opts.knownSecrets ?? []) !== added) findings.push({ rule: "secret", file: current, detail: "added line looks like a credential" });
    if (/^(<<<<<<<|>>>>>>>)( |$)|^=======$/.test(added)) findings.push({ rule: "conflict_marker", file: current, detail: "merge conflict marker" });
  }
  for (const f of files) {
    if (f.status.startsWith("D") && opts.isTestFile(f.path)) findings.push({ rule: "deleted_test", file: f.path, detail: "a test file was deleted" });
  }
  const sizes = new Map<string, number>();
  for (const m of patch.matchAll(/^diff --git a\/.+ b\/(.+)\n[\s\S]*?(?=^diff --git |$(?![\s\S]))/gm)) sizes.set(m[1]!, m[0].length);
  for (const [file, size] of sizes) if (size > 500_000) findings.push({ rule: "large_file", file, detail: `diff of ${Math.round(size / 1024)} KB` });
  return findings;
}
