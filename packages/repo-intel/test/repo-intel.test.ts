import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepo, renderRepoSummary } from "../src/index.ts";

const FIXTURES = resolve(__dirname, "../../../eval/repos");

function gitRepo(files: Record<string, string> | string): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-ri-"));
  if (typeof files === "string") cpSync(files, dir, { recursive: true });
  else for (const [p, c] of Object.entries(files)) writeFileSync(join(dir, p), c);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

describe("analyzeRepo", () => {
  it("profiles a Node repo without dependencies", () => {
    const p = analyzeRepo(gitRepo(join(FIXTURES, "node-strings")));
    expect(p.stacks).toEqual(["node"]);
    expect(p.packageManager).toBe("npm");
    expect(p.commands).toEqual([{ id: "test", kind: "test", command: "npm test", source: "package.json#scripts.test", cwd: "", stack: "node" }]);
    expect(p.languages).toEqual({ JavaScript: 2 });
    expect(p.hasTests).toBe(true);
    expect(renderRepoSummary(p)).toContain("src/strings.js");
  });

  it("profiles a Python repo with pytest", () => {
    const p = analyzeRepo(gitRepo(join(FIXTURES, "py-inventory")));
    expect(p.stacks).toEqual(["python"]);
    expect(p.commands.map((c) => c.kind)).toEqual(["test"]);
    expect(p.commands[0]!.command).toMatch(/-m pytest -q$/);
  });

  it("picks install and scripts by package manager, and skips npm's placeholder test", () => {
    const pkg = JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', lint: "eslint .", build: "tsc" }, devDependencies: { typescript: "5" } });
    const p = analyzeRepo(gitRepo({ "package.json": pkg, "pnpm-lock.yaml": "" }));
    expect(p.packageManager).toBe("pnpm");
    expect(p.commands).toEqual([
      { id: "install", kind: "install", command: "pnpm install --frozen-lockfile", source: "package.json#dependencies", cwd: "", stack: "node" },
      { id: "build", kind: "build", command: "pnpm run build", source: "package.json#scripts.build", cwd: "", stack: "node" },
      { id: "lint", kind: "lint", command: "pnpm run lint", source: "package.json#scripts.lint", cwd: "", stack: "node" },
    ]);
  });

  it("falls back to Makefile targets and detects Go", () => {
    const p = analyzeRepo(gitRepo({ "go.mod": "module x\n", "main.go": "package main\n", Makefile: "test:\n\tgo test ./...\nlint:\n\tgolangci-lint run\n" }));
    expect(p.stacks).toContain("go");
    expect(p.commands.find((c) => c.kind === "test")?.command).toBe("go test ./...");
  });

  it("ignores vendored and generated files", () => {
    const p = analyzeRepo(gitRepo({ "a.js": "", "package-lock.json": "{}" }));
    expect(p.files).toEqual(["a.js"]);
  });
});
