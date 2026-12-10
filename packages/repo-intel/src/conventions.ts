/**
 * Deterministic convention detection (BLUEPRINT §6.1, convention card without the LLM).
 * Facts, not opinions: what the repository already does, so agents can follow it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isTestFile, type RepoProfile } from "./index.ts";
import type { SymbolIndex } from "./symbols.ts";

export interface Conventions {
  facts: string[];
}

const read = (ws: string, p: string) => {
  try {
    return readFileSync(join(ws, p), "utf8");
  } catch {
    return "";
  }
};

function sample(ws: string, files: string[], n: number): string[] {
  const step = Math.max(1, Math.floor(files.length / n));
  return files.filter((_, i) => i % step === 0).slice(0, n).map((f) => read(ws, f));
}

function dominant<T extends string>(counts: Record<T, number>): T | undefined {
  const entries = Object.entries(counts) as [T, number][];
  const total = entries.reduce((s, [, c]) => s + c, 0);
  const best = entries.sort((a, b) => b[1] - a[1])[0];
  return best && total > 0 && best[1] / total >= 0.7 ? best[0] : undefined;
}

export function detectConventions(ws: string, profile: RepoProfile, index?: SymbolIndex): Conventions {
  const facts: string[] = [];
  const pkgText = read(ws, "package.json");
  const pkg = pkgText ? (JSON.parse(pkgText) as Record<string, unknown>) : undefined;
  const allDeps = pkg ? { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) } : {};
  const has = (d: string) => d in allDeps;

  const jsFiles = profile.files.filter((f) => /\.(m|c)?[jt]sx?$/.test(f) && !f.endsWith(".d.ts"));
  const pyFiles = profile.files.filter((f) => f.endsWith(".py"));

  if (jsFiles.length) {
    const ts = jsFiles.filter((f) => /\.[mc]?tsx?$/.test(f)).length;
    facts.push(ts > jsFiles.length / 2 ? "Language: TypeScript" : "Language: JavaScript");
    const texts = sample(ws, jsFiles.filter((f) => !isTestFile(f)), 12);
    const esm = texts.filter((t) => /^\s*(import|export)\s/m.test(t)).length;
    const cjs = texts.filter((t) => /\brequire\(|module\.exports/.test(t)).length;
    if (pkg?.type === "module" || esm > cjs) {
      facts.push("Modules: ES modules (import/export)");
      const withExt = texts.filter((t) => /from\s+["']\.{1,2}\/[^"']+\.(js|ts|mjs)["']/.test(t)).length;
      const without = texts.filter((t) => /from\s+["']\.{1,2}\/[^"'.]+["']/.test(t)).length;
      if (withExt > without) facts.push("Relative imports include the file extension (e.g. './util.js')");
    } else if (cjs) facts.push("Modules: CommonJS (require/module.exports)");
    const q = { single: 0, double: 0 } as Record<"single" | "double", number>;
    const semi = { yes: 0, no: 0 } as Record<"yes" | "no", number>;
    const indent = { "2 spaces": 0, "4 spaces": 0, tabs: 0 } as Record<"2 spaces" | "4 spaces" | "tabs", number>;
    for (const t of texts) {
      q.single += (t.match(/from\s+'/g) ?? []).length + (t.match(/=\s*'[^']*';?$/gm) ?? []).length;
      q.double += (t.match(/from\s+"/g) ?? []).length + (t.match(/=\s*"[^"]*";?$/gm) ?? []).length;
      for (const line of t.split("\n")) {
        if (/^\s*(const|let|var|return|import)\b.*[^{,(\s]\s*$/.test(line)) semi[line.trimEnd().endsWith(";") ? "yes" : "no"]++;
        if (/^\t+\S/.test(line)) indent.tabs++;
        else if (/^ {2}\S/.test(line)) indent["2 spaces"]++;
        else if (/^ {4}\S/.test(line) && !/^ {2}/.test(line.slice(2, 4))) indent["4 spaces"]++;
      }
    }
    const qd = dominant(q);
    if (qd) facts.push(`Strings: ${qd} quotes`);
    const sd = dominant(semi);
    if (sd) facts.push(sd === "yes" ? "Statements end with semicolons" : "No semicolons");
    const id = dominant(indent);
    if (id) facts.push(`Indentation: ${id}`);
  }

  if (pyFiles.length) {
    facts.push("Language: Python");
    const texts = sample(ws, pyFiles, 10);
    if (texts.some((t) => /def \w+\([^)]*:\s*\w+/.test(t) || /->\s*\w+/.test(t))) facts.push("Python functions use type hints");
    if (texts.some((t) => /^\s+"""/m.test(t))) facts.push("Functions/classes have docstrings");
  }

  // Test framework and layout.
  const tests = profile.files.filter(isTestFile);
  const testScript = String((pkg?.scripts as Record<string, string> | undefined)?.test ?? "");
  if (has("vitest") || /vitest/.test(testScript)) facts.push("Tests: Vitest");
  else if (has("jest") || /jest/.test(testScript)) facts.push("Tests: Jest");
  else if (has("mocha") || /mocha/.test(testScript)) facts.push("Tests: Mocha");
  else if (/node --test/.test(testScript)) facts.push("Tests: node:test with node:assert (run by `node --test`)");
  if (pyFiles.length && tests.some((t) => t.endsWith(".py"))) facts.push(tests.some((t) => read(ws, t).includes("import pytest")) || existsSync(join(ws, "conftest.py")) ? "Tests: pytest" : "Tests: Python test files");
  if (profile.files.includes("go.mod")) facts.push("Tests: go test, *_test.go next to the code");
  if (tests.length) {
    const dirs = new Map<string, number>();
    for (const t of tests) dirs.set(posix.dirname(t), (dirs.get(posix.dirname(t)) ?? 0) + 1);
    const top = [...dirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => (d === "." ? "(repo root)" : `${d}/`));
    const names = tests.slice(0, 3).map((t) => posix.basename(t));
    facts.push(`Test files live in ${top.join(", ")} and are named like ${names.join(", ")}`);
  } else {
    facts.push("No test files found");
  }

  // Naming of definitions.
  if (index) {
    const fnNames = [...index.files.values()].flatMap((f) => f.defs.filter((d) => d.kind === "function" || d.kind === "method").map((d) => d.name));
    const camel = fnNames.filter((n) => /^[a-z]+[A-Z]/.test(n)).length;
    const snake = fnNames.filter((n) => /^[a-z]+_[a-z]/.test(n)).length;
    if (camel + snake >= 3) facts.push(camel > snake ? "Functions use camelCase names" : "Functions use snake_case names");
  }

  // Tooling configs.
  const tools: string[] = [];
  if (profile.files.some((f) => /^\.prettierrc/.test(f) || f === "prettier.config.js") || "prettier" in (pkg ?? {})) tools.push("Prettier");
  if (profile.files.some((f) => /^(\.eslintrc|eslint\.config\.)/.test(f))) tools.push("ESLint");
  if (profile.files.includes(".editorconfig")) tools.push("EditorConfig");
  if (/\[tool\.ruff/.test(read(ws, "pyproject.toml")) || profile.files.includes("ruff.toml")) tools.push("Ruff");
  if (/\[tool\.black/.test(read(ws, "pyproject.toml"))) tools.push("Black");
  if (tools.length) facts.push(`Formatting/lint tools configured: ${tools.join(", ")} — match their style`);
  return { facts };
}

export function renderConventions(c: Conventions): string {
  return c.facts.map((f) => `- ${f}`).join("\n");
}
