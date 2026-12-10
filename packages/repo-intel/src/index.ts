/**
 * Repository intelligence, P1 subset (BLUEPRINT §6): deterministic inventory, stack detection and
 * command discovery. No LLM involved. Symbol index, repo map and module cards arrive in P2.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export type CommandKind = "install" | "build" | "typecheck" | "lint" | "test";
export const CHECK_KINDS: readonly Exclude<CommandKind, "install">[] = ["build", "typecheck", "lint", "test"];

export interface DiscoveredCommand {
  kind: CommandKind;
  command: string;
  /** Where it came from, e.g. "package.json#scripts.test". */
  source: string;
}

export interface RepoProfile {
  fileCount: number;
  files: string[];
  languages: Record<string, number>;
  stacks: string[];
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
const NOISE = [/(^|\/)node_modules\//, /(^|\/)(dist|build|out|target|vendor|\.next|coverage|__pycache__|\.venv|venv)\//, /\.min\.(js|css)$/, /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|go\.sum)$/];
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

const NPM_PLACEHOLDER_TEST = /no test specified/;

function nodeCommands(ws: string, add: (c: DiscoveredCommand) => void): string | undefined {
  const pkg = readJson(join(ws, "package.json"));
  if (!pkg) return undefined;
  const pm = existsSync(join(ws, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(ws, "yarn.lock")) ? "yarn" : existsSync(join(ws, "bun.lockb")) || existsSync(join(ws, "bun.lock")) ? "bun" : "npm";
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  const deps = { ...(pkg.dependencies as object | undefined), ...(pkg.devDependencies as object | undefined) };

  if (Object.keys(deps).length > 0) {
    const install =
      pm === "npm" ? (existsSync(join(ws, "package-lock.json")) ? "npm ci" : "npm install")
      : pm === "pnpm" ? "pnpm install --frozen-lockfile"
      : pm === "yarn" ? "yarn install --frozen-lockfile"
      : "bun install --frozen-lockfile";
    add({ kind: "install", command: install, source: "package.json#dependencies" });
  }
  const run = (s: string) => (pm === "npm" ? `npm run ${s}` : `${pm} run ${s}`);
  const pick = (kind: CommandKind, names: string[]) => {
    const name = names.find((n) => typeof scripts[n] === "string" && scripts[n]!.trim() !== "");
    if (!name) return;
    if (kind === "test" && NPM_PLACEHOLDER_TEST.test(scripts[name]!)) return;
    add({ kind, command: kind === "test" && name === "test" ? `${pm} test` : run(name), source: `package.json#scripts.${name}` });
  };
  pick("build", ["build"]);
  pick("typecheck", ["typecheck", "type-check", "tsc", "check-types"]);
  pick("lint", ["lint"]);
  pick("test", ["test", "test:unit"]);
  return pm;
}

function pythonCommands(ws: string, files: string[], add: (c: DiscoveredCommand) => void): boolean {
  const pyproject = readText(join(ws, "pyproject.toml"));
  const isPython = pyproject !== "" || existsSync(join(ws, "setup.py")) || existsSync(join(ws, "requirements.txt")) || files.some((f) => f.endsWith(".py"));
  if (!isPython) return false;
  const py = process.platform === "win32" ? "python" : "python3";
  // Dependency installation for Python needs an isolated venv; deferred to the sandbox work (P6).
  if (files.some((f) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f)) || existsSync(join(ws, "pytest.ini")) || /\[tool\.pytest/.test(pyproject)) {
    add({ kind: "test", command: `${py} -m pytest -q`, source: "python test files" });
  }
  if (/\[tool\.ruff/.test(pyproject) || existsSync(join(ws, "ruff.toml"))) add({ kind: "lint", command: "ruff check .", source: "ruff config" });
  if (/\[tool\.mypy/.test(pyproject) || existsSync(join(ws, "mypy.ini"))) add({ kind: "typecheck", command: `${py} -m mypy .`, source: "mypy config" });
  return true;
}

function otherEcosystems(ws: string, add: (c: DiscoveredCommand) => void, stacks: string[]) {
  if (existsSync(join(ws, "go.mod"))) {
    stacks.push("go");
    add({ kind: "build", command: "go build ./...", source: "go.mod" });
    add({ kind: "lint", command: "go vet ./...", source: "go.mod" });
    add({ kind: "test", command: "go test ./...", source: "go.mod" });
  }
  if (existsSync(join(ws, "Cargo.toml"))) {
    stacks.push("rust");
    add({ kind: "build", command: "cargo build", source: "Cargo.toml" });
    add({ kind: "test", command: "cargo test", source: "Cargo.toml" });
  }
  if (existsSync(join(ws, "pom.xml"))) {
    stacks.push("java-maven");
    add({ kind: "test", command: "mvn -q test", source: "pom.xml" });
  } else if (existsSync(join(ws, "build.gradle")) || existsSync(join(ws, "build.gradle.kts"))) {
    stacks.push("java-gradle");
    const gradle = existsSync(join(ws, "gradlew")) ? (process.platform === "win32" ? "gradlew.bat" : "./gradlew") : "gradle";
    add({ kind: "test", command: `${gradle} test`, source: "build.gradle" });
  }
}

function makeTargets(ws: string, add: (c: DiscoveredCommand) => void) {
  const mk = readText(join(ws, "Makefile"));
  if (!mk) return;
  for (const kind of ["build", "lint", "test"] as const) {
    if (new RegExp(`^${kind}\\s*:`, "m").test(mk)) add({ kind, command: `make ${kind}`, source: `Makefile#${kind}` });
  }
}

export function analyzeRepo(ws: string): RepoProfile {
  const all = listTrackedFiles(ws);
  const files = all.filter((f) => !isNoise(f));
  const languages: Record<string, number> = {};
  for (const f of files) {
    const lang = LANG_BY_EXT[extname(f).toLowerCase()];
    if (lang) languages[lang] = (languages[lang] ?? 0) + 1;
  }

  const commands: DiscoveredCommand[] = [];
  // First source wins per kind (ecosystem manifests before Makefile fallbacks).
  const add = (c: DiscoveredCommand) => {
    if (!commands.some((x) => x.kind === c.kind)) commands.push(c);
  };
  const stacks: string[] = [];
  const packageManager = nodeCommands(ws, add);
  if (packageManager) stacks.push("node");
  if (pythonCommands(ws, files, add)) stacks.push("python");
  otherEcosystems(ws, add, stacks);
  makeTargets(ws, add);

  const readme = files.find((f) => /^readme(\.md|\.rst|\.txt)?$/i.test(f));
  const readmeExcerpt = readme ? readText(join(ws, readme)).split("\n").slice(0, 30).join("\n").slice(0, 2000) : undefined;

  return {
    fileCount: files.length,
    files,
    languages,
    stacks,
    ...(packageManager ? { packageManager } : {}),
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
  const cmds = profile.commands.filter((c) => c.kind !== "install").map((c) => `- ${c.kind}: \`${c.command}\``).join("\n") || "- (no checks discovered)";
  const shown = profile.files.slice(0, maxFiles);
  const more = profile.files.length > maxFiles ? `\n… and ${profile.files.length - maxFiles} more files` : "";
  return [
    `Stack: ${profile.stacks.join(", ") || "unknown"}${profile.packageManager ? ` (package manager: ${profile.packageManager})` : ""}`,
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
