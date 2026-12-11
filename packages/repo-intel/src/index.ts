/**
 * Repository intelligence, P1 subset (BLUEPRINT §6): deterministic inventory, stack detection and
 * command discovery. No LLM involved. Symbol index, repo map and module cards arrive in P2.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";

export type CommandKind = "install" | "build" | "typecheck" | "lint" | "test";
export const CHECK_KINDS: readonly Exclude<CommandKind, "install">[] = ["build", "typecheck", "lint", "test"];

export interface DiscoveredCommand {
  /** Unique id: the kind for the root project ("test"), "<dir>:<kind>" for sub-projects ("backend:test"). */
  id: string;
  kind: CommandKind;
  command: string;
  /** Where it came from, e.g. "backend/pyproject.toml". */
  source: string;
  /** Working directory relative to the repository root ("" = root). */
  cwd: string;
  /** Extra environment variables for this command (e.g. where uv keeps the virtualenv). */
  env?: Record<string, string>;
  /** Project stack ("node", "uv", "python", "go", ...): picks the sandbox image. */
  stack?: string;
}

export interface ProjectInfo {
  /** Directory relative to the repository root ("" = root). */
  dir: string;
  stack: string;
  /** npm/pnpm/yarn/bun, or uv/pip for Python. */
  tool?: string;
}

export interface RepoProfile {
  fileCount: number;
  files: string[];
  languages: Record<string, number>;
  stacks: string[];
  /** Every project found (root and sub-projects such as backend/ and frontend/). */
  projects: ProjectInfo[];
  packageManager?: string;
  commands: DiscoveredCommand[];
  topLevel: string[];
  readmeExcerpt?: string;
  hasTests: boolean;
}

const LANG_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript",
  ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".cs": "C#",
  ".rb": "Ruby", ".php": "PHP", ".swift": "Swift", ".c": "C", ".h": "C", ".cpp": "C++", ".hpp": "C++",
  ".vue": "Vue", ".svelte": "Svelte", ".scala": "Scala", ".dart": "Dart",
};

/** Paths that are vendored, generated or otherwise not worth an agent's attention. */
// Other AI tools' config dirs hold instructions aimed at agents: a classic prompt-injection channel.
// They are never indexed or put into context packs (agents may still read them explicitly, as data).
const AGENT_CONFIG = /(^|\/)\.(pi|claude|cursor|codex|continue|windsurf|aider[\w.-]*)\//;
const NOISE = [AGENT_CONFIG, /(^|\/)node_modules\//, /(^|\/)(dist|build|out|target|vendor|\.next|coverage|__pycache__|\.venv|venv)\//, /\.min\.(js|css)$/, /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|go\.sum|uv\.lock)$/];
export const isNoise = (p: string) => NOISE.some((r) => r.test(p));

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/;
export const isTestFile = (p: string) => TEST_FILE.test(p);

export function listTrackedFiles(ws: string): string[] {
  const outp = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ws, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return outp.toString("utf8").split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/")).sort();
}

const readJson = (p: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};
const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const q = (p: string) => `"${p}"`;

let uvAvailable: boolean | undefined;
/** Is `uv` on PATH? Checked once per process. */
export function hasUv(): boolean {
  if (uvAvailable === undefined) {
    try {
      execFileSync("uv", ["--version"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
      uvAvailable = true;
    } catch {
      uvAvailable = false;
    }
  }
  return uvAvailable;
}

const MANIFESTS = ["package.json", "pyproject.toml", "setup.py", "requirements.txt", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts"];

/**
 * Directories that hold a project manifest: the root, plus sub-directories up to two levels deep
 * (monorepos such as backend/ + frontend/, or apps/web). Sub-packages of a root npm/pnpm/yarn
 * workspace are left to the root's own scripts.
 */
const JVM_MANIFESTS = new Set(["pom.xml", "build.gradle", "build.gradle.kts"]);
const isSolution = (n: string) => /\.slnx?$/i.test(n);
const isDotnetProject = (n: string) => /\.(cs|fs|vb)proj$/i.test(n);

export function findProjectDirs(ws: string, files: string[]): string[] {
  const manifests = new Map<string, string[]>();
  for (const f of files) {
    const parts = f.split("/");
    const name = parts.at(-1)!;
    if (!(MANIFESTS.includes(name) || isSolution(name) || isDotnetProject(name)) || parts.length > 3) continue;
    const dir = parts.slice(0, -1).join("/");
    manifests.set(dir, [...(manifests.get(dir) ?? []), name]);
  }
  const rootPkg = readJson(join(ws, "package.json"));
  const rootWorkspaces = !!rootPkg?.workspaces || existsSync(join(ws, "pnpm-workspace.yaml"));
  // Aggregators build their children themselves: a multi-module Maven/Gradle build, or a .NET solution.
  const jvmAggregator = (d: string) => existsSync(join(ws, d, "settings.gradle")) || existsSync(join(ws, d, "settings.gradle.kts")) || /<modules>/.test(safeRead(join(ws, d, "pom.xml")));
  const hasSolution = (d: string) => (manifests.get(d) ?? []).some(isSolution);
  const ancestors = (d: string) => [...manifests.keys()].filter((a) => a !== d && (a === "" || d.startsWith(`${a}/`)));
  return [...manifests.keys()]
    .filter((d) => d === "" || !(rootWorkspaces && existsSync(join(ws, d, "package.json")) && !MANIFESTS.slice(1).some((m) => existsSync(join(ws, d, m)))))
    .filter((d) => {
      const own = manifests.get(d) ?? [];
      const up = ancestors(d);
      if (own.every((m) => JVM_MANIFESTS.has(m)) && up.some(jvmAggregator)) return false;
      if (own.every(isDotnetProject) && up.some(hasSolution)) return false;
      return true;
    })
    .sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
}

type Platform = "win32" | "linux" | "darwin";

interface Ctx {
  platform: Platform;
  uv: boolean;
  ws: string;
  /** Project directory relative to the root. */
  dir: string;
  files: string[];
  toolDir: string;
  add: (c: Omit<DiscoveredCommand, "id" | "cwd">) => void;
}

const NPM_PLACEHOLDER_TEST = /no test specified/;

function nodeProject(c: Ctx): string | undefined {
  const abs = join(c.ws, c.dir);
  const pkg = readJson(join(abs, "package.json"));
  if (!pkg) return undefined;
  const pm = existsSync(join(abs, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(abs, "yarn.lock")) ? "yarn" : existsSync(join(abs, "bun.lockb")) || existsSync(join(abs, "bun.lock")) ? "bun" : "npm";
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  const deps = { ...(pkg.dependencies as object | undefined), ...(pkg.devDependencies as object | undefined) };
  const where = c.dir ? `${c.dir}/package.json` : "package.json";
  if (Object.keys(deps).length > 0) {
    const install =
      pm === "npm" ? (existsSync(join(abs, "package-lock.json")) ? "npm ci --prefer-offline --no-audit --no-fund" : "npm install --prefer-offline --no-audit --no-fund")
      : pm === "pnpm" ? "pnpm install --frozen-lockfile"
      : pm === "yarn" ? "yarn install --frozen-lockfile"
      : "bun install --frozen-lockfile";
    c.add({ kind: "install", command: install, source: `${where}#dependencies` });
  }
  const run = (s: string) => (pm === "npm" ? `npm run ${s}` : `${pm} run ${s}`);
  const pick = (kind: CommandKind, names: string[]) => {
    const name = names.find((n) => typeof scripts[n] === "string" && scripts[n]!.trim() !== "");
    if (!name) return;
    if (kind === "test" && NPM_PLACEHOLDER_TEST.test(scripts[name]!)) return;
    c.add({ kind, command: kind === "test" && name === "test" ? `${pm} test` : run(name), source: `${where}#scripts.${name}` });
  };
  pick("build", ["build"]);
  pick("typecheck", ["typecheck", "type-check", "tsc", "check-types"]);
  pick("lint", ["lint"]);
  pick("test", ["test", "test:unit"]);
  return pm;
}

/**
 * Python projects get a real environment OUTSIDE the repository copy (so it never shows up in a diff):
 *   - uv projects (uv.lock or [tool.uv]) → `uv sync` + `uv run …`, with the venv under toolDir;
 *   - otherwise → `python -m venv` under toolDir + `pip install -e .` / requirements files.
 * Without dependencies installed, tests fail at import time and validation would be blind.
 */
/** Files that make a folder a Python project of its own (its .py files are then not the root's). */
const PY_MANIFESTS = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "requirements-dev.txt", "dev-requirements.txt", "requirements_dev.txt"];

function pythonProject(c: Ctx, allowLooseFiles: boolean): string | undefined {
  const abs = join(c.ws, c.dir);
  const pyproject = readText(join(abs, "pyproject.toml"));
  const hasSetup = existsSync(join(abs, "setup.py")) || existsSync(join(abs, "setup.cfg"));
  const reqFiles = PY_MANIFESTS.filter((f) => f.endsWith(".txt") && existsSync(join(abs, f)));
  const prefix = c.dir ? `${c.dir}/` : "";
  const ownFiles = c.files.filter((f) => f.startsWith(prefix));
  const hasManifest = pyproject !== "" || hasSetup || reqFiles.length > 0;
  if (!hasManifest && !(allowLooseFiles && ownFiles.some((f) => f.endsWith(".py")))) return undefined;

  const hasTests = ownFiles.some((f) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f)) || existsSync(join(abs, "pytest.ini")) || /\[tool\.pytest/.test(pyproject);
  const ruff = /\[tool\.ruff/.test(pyproject) || existsSync(join(abs, "ruff.toml"));
  const mypy = /\[tool\.mypy/.test(pyproject) || existsSync(join(abs, "mypy.ini"));
  const where = `${prefix}${pyproject ? "pyproject.toml" : hasSetup ? "setup.py" : reqFiles[0] ?? "*.py"}`;
  const venv = (c.platform === "win32" ? join : (...p: string[]) => p.join("/"))(c.toolDir, `venv-${(c.dir || "root").replace(/[^\w.-]+/g, "_")}`);

  const usesUv = (existsSync(join(abs, "uv.lock")) || /\[tool\.uv/.test(pyproject)) && c.uv;
  if (usesUv) {
    const frozen = existsSync(join(abs, "uv.lock")) ? " --frozen" : "";
    const env = { UV_PROJECT_ENVIRONMENT: venv, UV_LINK_MODE: "copy" };
    c.add({ kind: "install", command: `uv sync${frozen}`, source: `${prefix}uv.lock`, env, stack: "uv" });
    if (hasTests) c.add({ kind: "test", command: `uv run${frozen} pytest -q`, source: where, env, stack: "uv" });
    if (ruff) c.add({ kind: "lint", command: `uv run${frozen} ruff check .`, source: where, env, stack: "uv" });
    if (mypy) c.add({ kind: "typecheck", command: `uv run${frozen} mypy .`, source: where, env, stack: "uv" });
    return "uv";
  }

  const sysPy = c.platform === "win32" ? "python" : "python3";
  if (!hasManifest) {
    // Loose scripts with no declared dependencies: nothing to install, use the system interpreter.
    if (hasTests) c.add({ kind: "test", command: `${sysPy} -m pytest -q`, source: where });
    if (ruff) c.add({ kind: "lint", command: "ruff check .", source: where });
    return "system";
  }
  // Inside a container the venv path is POSIX even when the factory itself runs on Windows.
  const vpy = c.platform === "win32" ? join(venv, "Scripts", "python.exe") : [venv, "bin", "python"].join("/");
  const installs = [
    ...(pyproject || hasSetup ? ["-e ."] : []),
    ...reqFiles.map((f) => `-r ${f}`),
    ...(hasTests ? ["pytest"] : []),
    ...(ruff ? ["ruff"] : []),
    ...(mypy ? ["mypy"] : []),
  ];
  if (installs.length) {
    // The venv persists between runs (per-project env dir), and pip never removes a package dropped from
    // the requirements. A stamp named after the hash of the requirement inputs marks a venv built from
    // exactly these inputs; any change (or no stamp) rebuilds it from scratch. pip install still runs
    // every time so an editable install points at this run's workspace.
    const hash = createHash("sha1");
    for (const f of ["pyproject.toml", "setup.py", "setup.cfg", ...reqFiles]) hash.update(`${f}\0${readText(join(abs, f))}\0`);
    hash.update(installs.join(" "));
    const stamp = (c.platform === "win32" ? join : (...p: string[]) => p.join("/"))(venv, `.factory-reqs-${hash.digest("hex").slice(0, 12)}`);
    const pip = `${q(vpy)} -m pip install -q ${installs.join(" ")}`;
    c.add({
      kind: "install",
      command: c.platform === "win32"
        ? `(if not exist ${q(stamp)} (rmdir /s /q ${q(venv)} 2>nul & ${sysPy} -m venv ${q(venv)})) && ${pip} && type nul > ${q(stamp)}`
        : `{ [ -f ${q(stamp)} ] || { rm -rf ${q(venv)} && ${sysPy} -m venv ${q(venv)}; }; } && ${pip} && touch ${q(stamp)}`,
      source: where,
      env: { PIP_DISABLE_PIP_VERSION_CHECK: "1" },
    });
  }
  if (hasTests) c.add({ kind: "test", command: `${q(vpy)} -m pytest -q`, source: where });
  if (ruff) c.add({ kind: "lint", command: `${q(vpy)} -m ruff check .`, source: where });
  if (mypy) c.add({ kind: "typecheck", command: `${q(vpy)} -m mypy .`, source: where });
  return "pip";
}

function otherProjects(c: Ctx): string | undefined {
  const abs = join(c.ws, c.dir);
  const prefix = c.dir ? `${c.dir}/` : "";
  if (existsSync(join(abs, "go.mod"))) {
    c.add({ kind: "build", command: "go build ./...", source: `${prefix}go.mod`, stack: "go" });
    c.add({ kind: "lint", command: "go vet ./...", source: `${prefix}go.mod`, stack: "go" });
    c.add({ kind: "test", command: "go test ./...", source: `${prefix}go.mod`, stack: "go" });
    return "go";
  }
  if (existsSync(join(abs, "Cargo.toml"))) {
    c.add({ kind: "build", command: "cargo build", source: `${prefix}Cargo.toml`, stack: "rust" });
    c.add({ kind: "test", command: "cargo test", source: `${prefix}Cargo.toml`, stack: "rust" });
    return "rust";
  }
  // Dependency caches live in the run's tool dir, so installs (with network) fill them and checks
  // (without network inside containers) run offline from them.
  const tool = (...p: string[]) => (c.platform === "win32" ? join(c.toolDir, ...p) : [c.toolDir, ...p].join("/"));
  if (existsSync(join(abs, "pom.xml"))) {
    const wrapper = existsSync(join(abs, "mvnw")) || existsSync(join(abs, "mvnw.cmd"));
    const mvn = `${wrapper ? (c.platform === "win32" ? "mvnw.cmd" : "./mvnw") : "mvn"} -B -q -Dmaven.repo.local=${q(tool("m2"))}`;
    const src = `${prefix}pom.xml`;
    c.add({ kind: "install", command: `${mvn} -DskipTests test-compile dependency:resolve`, source: src, stack: "java" });
    c.add({ kind: "build", command: `${mvn} -o -DskipTests compile`, source: src, stack: "java" });
    c.add({ kind: "test", command: `${mvn} -o test`, source: src, stack: "java" });
    return "java-maven";
  }
  const gradleFile = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].find((f) => existsSync(join(abs, f)));
  if (gradleFile) {
    const gradle = existsSync(join(abs, "gradlew")) ? (c.platform === "win32" ? "gradlew.bat" : "./gradlew") : "gradle";
    const env = { GRADLE_USER_HOME: tool("gradle") };
    const src = `${prefix}${gradleFile}`;
    c.add({ kind: "install", command: `${gradle} --no-daemon -q dependencies`, source: src, env, stack: "gradle" });
    c.add({ kind: "build", command: `${gradle} --no-daemon --offline -q assemble`, source: src, env, stack: "gradle" });
    c.add({ kind: "test", command: `${gradle} --no-daemon --offline -q test`, source: src, env, stack: "gradle" });
    return "java-gradle";
  }
  const dotnet = dotnetEntry(c, abs);
  if (dotnet) {
    const env = { DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1", NUGET_PACKAGES: tool("nuget") };
    const src = `${prefix}${dotnet.entry}`;
    const target = dotnet.entry.includes("/") ? ` ${q(dotnet.entry)}` : dotnet.single ? "" : ` ${q(dotnet.entry)}`;
    c.add({ kind: "install", command: `dotnet restore${target}`, source: src, env, stack: "dotnet" });
    c.add({ kind: "build", command: `dotnet build${target} --no-restore -nologo`, source: src, env, stack: "dotnet" });
    if (dotnet.hasTests) c.add({ kind: "test", command: `dotnet test${target} --no-restore -nologo`, source: src, env, stack: "dotnet" });
    if (existsSync(join(abs, ".editorconfig"))) c.add({ kind: "lint", command: `dotnet format${target} --verify-no-changes --no-restore`, source: src, env, stack: "dotnet" });
    return "dotnet";
  }
  return undefined;
}

/**
 * .NET entry point: a solution file at the project dir (preferred), else the only project file.
 * Test projects are recognised by the test SDK reference or a *Tests project name.
 */
function dotnetEntry(c: Ctx, abs: string): { entry: string; single: boolean; hasTests: boolean } | undefined {
  const own = c.files.filter((f) => (c.dir ? f.startsWith(`${c.dir}/`) : true)).map((f) => (c.dir ? f.slice(c.dir.length + 1) : f));
  const slns = own.filter((f) => !f.includes("/") && /\.slnx?$/i.test(f));
  const projs = own.filter((f) => /\.(cs|fs|vb)proj$/i.test(f));
  // Without a solution here, only project files directly in this dir count (nested ones are their own projects).
  if (!slns.length && !projs.some((p) => !p.includes("/"))) return undefined;
  const hasTests = projs.some((p) => /tests?\.(cs|fs|vb)proj$/i.test(p) || /Microsoft\.NET\.Test\.Sdk/.test(safeRead(join(abs, p))));
  if (slns.length) return { entry: slns[0]!, single: slns.length === 1 && !own.some((f) => !f.includes("/") && /\.(cs|fs|vb)proj$/i.test(f)), hasTests };
  const top = projs.filter((p) => !p.includes("/"));
  if (top.length === 1) return { entry: top[0]!, single: true, hasTests };
  // Several projects without a solution: build the first non-test one; tests run per test project.
  return { entry: projs.find((p) => !/tests?\.(cs|fs|vb)proj$/i.test(p)) ?? projs[0]!, single: false, hasTests };
}

function safeRead(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function makeTargets(ws: string, add: Ctx["add"]) {
  const mk = readText(join(ws, "Makefile"));
  if (!mk) return;
  for (const kind of ["build", "lint", "test"] as const) {
    if (new RegExp(`^${kind}\\s*:`, "m").test(mk)) add({ kind, command: `make ${kind}`, source: `Makefile#${kind}` });
  }
}

export interface AnalyzeOptions {
  /** Where tool environments (Python venvs) live; must be OUTSIDE the workspace. Default: <ws>/../tools. */
  toolDir?: string;
  /** Platform the commands will RUN on ("linux" inside a container). Default: this machine. */
  platform?: Platform;
  /** Whether uv is available where commands run (true for the uv sandbox image). Default: probe PATH. */
  uv?: boolean;
}

export function analyzeRepo(ws: string, opts: AnalyzeOptions = {}): RepoProfile {
  const all = listTrackedFiles(ws);
  const files = all.filter((f) => !isNoise(f));
  const languages: Record<string, number> = {};
  for (const f of files) {
    const lang = LANG_BY_EXT[extname(f).toLowerCase()];
    if (lang) languages[lang] = (languages[lang] ?? 0) + 1;
  }
  const toolDir = opts.toolDir ?? join(dirname(ws), "tools");

  const commands: DiscoveredCommand[] = [];
  const projects: ProjectInfo[] = [];
  const dirs = findProjectDirs(ws, all);
  if (!dirs.includes("")) dirs.unshift("");
  const subprojects = dirs.filter((d) => d !== "");

  for (const dir of dirs) {
    // First source wins per kind within a project (ecosystem manifests before Makefile fallbacks).
    let currentStack = "default";
    const add: Ctx["add"] = (cmd) => {
      const id = dir ? `${dir}:${cmd.kind}` : cmd.kind;
      if (!commands.some((x) => x.id === id)) commands.push({ ...cmd, id, cwd: dir, stack: cmd.stack ?? currentStack });
    };
    const c: Ctx = { ws, dir, files, toolDir, add, platform: opts.platform ?? (process.platform as Platform), uv: opts.uv ?? hasUv() };
    currentStack = "node";
    const node = nodeProject(c);
    if (node) projects.push({ dir, stack: "node", tool: node });
    // Loose .py files only make a Python project at the root when no sub-project claims Python.
    currentStack = "python";
    const py = pythonProject(c, dir === "" && !subprojects.some((d) => PY_MANIFESTS.some((m) => existsSync(join(ws, d, m)))));
    if (py) projects.push({ dir, stack: "python", tool: py });
    currentStack = "default";
    const other = otherProjects(c);
    if (other) projects.push({ dir, stack: other });
    if (dir === "") makeTargets(ws, add);
  }

  const readme = files.find((f) => /^readme(\.md|\.rst|\.txt)?$/i.test(f));
  const readmeExcerpt = readme ? readText(join(ws, readme)).split("\n").slice(0, 30).join("\n").slice(0, 2000) : undefined;
  const rootNode = projects.find((p) => p.dir === "" && p.stack === "node");

  return {
    fileCount: files.length,
    files,
    languages,
    stacks: [...new Set(projects.map((p) => p.stack))],
    projects,
    ...(rootNode?.tool ? { packageManager: rootNode.tool } : {}),
    commands,
    topLevel: [...new Set(files.map((f) => f.split("/")[0]!))].sort(),
    ...(readmeExcerpt ? { readmeExcerpt } : {}),
    hasTests: files.some(isTestFile),
  };
}

export function commandFor(profile: RepoProfile, kind: CommandKind): DiscoveredCommand | undefined {
  return profile.commands.find((c) => c.kind === kind);
}

/** Compact, prompt-ready description of the repository. */
export function renderRepoSummary(profile: RepoProfile, maxFiles = 150): string {
  const langs = Object.entries(profile.languages).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} (${n})`).join(", ") || "unknown";
  const cmds = profile.commands.filter((c) => c.kind !== "install").map((c) => `- ${c.id}: \`${c.command}\`${c.cwd ? ` (run in ${c.cwd}/)` : ""}`).join("\n") || "- (no checks discovered)";
  const shown = profile.files.slice(0, maxFiles);
  const more = profile.files.length > maxFiles ? `\n… and ${profile.files.length - maxFiles} more files` : "";
  return [
    `Projects: ${profile.projects.map((p) => `${p.dir ? `${p.dir}/` : "(root)"} ${p.stack}${p.tool ? ` (${p.tool})` : ""}`).join("; ") || "unknown"}`,
    `Languages: ${langs}`,
    `Checks:\n${cmds}`,
    `Files (${profile.fileCount}):\n${shown.join("\n")}${more}`,
  ].join("\n\n");
}

/** File size in bytes, or -1 if missing. */
export function fileSize(ws: string, rel: string): number {
  try {
    return statSync(join(ws, rel)).size;
  } catch {
    return -1;
  }
}

export * from "./symbols.ts";
export * from "./repomap.ts";
export * from "./conventions.ts";
export * from "./lexical.ts";
