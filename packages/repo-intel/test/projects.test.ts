import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepo, hasUv } from "../src/index.ts";

function repo(files: Record<string, string>): string {
  const ws = join(mkdtempSync(join(tmpdir(), "sf-proj-")), "workspace");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, p)), { recursive: true });
    writeFileSync(join(ws, p), c);
  }
  execFileSync("git", ["init", "-q"], { cwd: ws });
  return ws;
}

const PYPROJECT = '[project]\nname = "orderauto"\nversion = "0.1.0"\n\n[tool.pytest.ini_options]\npythonpath = ["src"]\n\n[tool.ruff]\nline-length = 100\n';

describe("project discovery", () => {
  it("finds backend/ and frontend/ projects in a monorepo and runs checks in each folder", () => {
    const ws = repo({
      "README.md": "# app",
      "backend/pyproject.toml": PYPROJECT,
      "backend/uv.lock": "version = 1\n",
      "backend/src/orderauto/__init__.py": "",
      "backend/tests/test_models.py": "def test_x():\n    assert True\n",
      "frontend/package.json": JSON.stringify({ scripts: { test: "vitest", lint: "eslint .", build: "vite build" }, devDependencies: { vitest: "1" } }),
      "frontend/package-lock.json": "{}",
    });
    const toolDir = join(dirname(ws), "tools");
    const p = analyzeRepo(ws, { toolDir });
    expect(p.projects.map((x) => `${x.dir}:${x.stack}`)).toEqual(expect.arrayContaining(["backend:python", "frontend:node"]));
    const byId = Object.fromEntries(p.commands.map((c) => [c.id, c]));
    expect(Object.keys(byId).sort()).toEqual(
      hasUv()
        ? ["backend:install", "backend:lint", "backend:test", "frontend:build", "frontend:install", "frontend:lint", "frontend:test"]
        : ["backend:install", "backend:lint", "backend:test", "frontend:build", "frontend:install", "frontend:lint", "frontend:test"],
    );
    expect(byId["frontend:test"]).toMatchObject({ cwd: "frontend", command: "npm test" });
    expect(byId["frontend:install"]).toMatchObject({ cwd: "frontend", command: "npm ci --prefer-offline --no-audit --no-fund" });
    expect(byId["backend:test"]!.cwd).toBe("backend");
    // No root-level Python check that would run pytest from the wrong folder.
    expect(p.commands.some((c) => c.cwd === "" && c.kind === "test")).toBe(false);
    if (hasUv()) {
      expect(byId["backend:install"]!.command).toBe("uv sync --frozen");
      expect(byId["backend:test"]!.command).toBe("uv run --frozen pytest -q");
      // The virtualenv lives outside the workspace, so it can never appear in a diff.
      expect(byId["backend:test"]!.env?.UV_PROJECT_ENVIRONMENT).toBe(join(toolDir, "venv-backend"));
    }
  });

  it("does not add a root pytest check for a requirements.txt backend's .py files (they'd run twice)", () => {
    const ws = repo({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
      "backend/requirements.txt": "fastapi\n",
      "backend/main.py": "",
      "backend/test_api.py": "def test_x():\n    assert True\n",
    });
    const p = analyzeRepo(ws, { toolDir: join(dirname(ws), "tools") });
    expect(p.commands.filter((c) => c.kind === "test").map((c) => c.id)).toEqual(["backend:test"]);
    expect(p.projects.some((x) => x.dir === "" && x.stack === "python")).toBe(false);
  });

  it("uses a venv + pip outside the workspace for Python projects without uv", () => {
    const ws = repo({ "pyproject.toml": PYPROJECT, "requirements-dev.txt": "pytest\n", "tests/test_a.py": "def test_a():\n    pass\n" });
    const toolDir = join(dirname(ws), "tools");
    const p = analyzeRepo(ws, { toolDir });
    const install = p.commands.find((c) => c.id === "install")!;
    expect(install.command).toMatch(/-m venv ".*venv-root"/);
    expect(install.command).toContain("pip install -q -e . -r requirements-dev.txt pytest ruff");
    expect(install.command).toContain(`${process.platform === "win32" ? "python" : "python3"} -m venv "${join(toolDir, "venv-root")}"`);
    expect(p.commands.find((c) => c.id === "test")!.command).toMatch(/venv-root.*python(\.exe)?" -m pytest -q$/);
  });

  it("recreates a non-uv venv only when its requirements change (stamp in the venv dir)", () => {
    const files = { "pyproject.toml": PYPROJECT, "requirements-dev.txt": "pytest\n", "tests/test_a.py": "def test_a():\n    pass\n" };
    const install = (ws: string, platform: "win32" | "linux") => analyzeRepo(ws, { toolDir: "/tools", platform, uv: false }).commands.find((c) => c.id === "install")!.command;
    const linux = install(repo(files), "linux");
    const stamp = /"\/tools\/venv-root\/\.factory-reqs-([0-9a-f]{12})"/.exec(linux)?.[1];
    expect(stamp).toBeTruthy();
    expect(linux).toBe(`{ [ -f "/tools/venv-root/.factory-reqs-${stamp}" ] || { rm -rf "/tools/venv-root" && python3 -m venv "/tools/venv-root"; }; } && "/tools/venv-root/bin/python" -m pip install -q -e . -r requirements-dev.txt pytest ruff && touch "/tools/venv-root/.factory-reqs-${stamp}"`);
    // Same inputs → same stamp; a changed requirements file → a new stamp, so the venv is rebuilt.
    expect(install(repo(files), "linux")).toBe(linux);
    expect(install(repo({ ...files, "requirements-dev.txt": "pytest\nrequests\n" }), "linux")).not.toBe(linux);
    expect(install(repo({ ...files, "pyproject.toml": PYPROJECT.replace("0.1.0", "0.2.0") }), "linux")).not.toBe(linux);
    if (process.platform === "win32") {
      const win = install(repo(files), "win32");
      const venv = join("/tools", "venv-root");
      const winStamp = join(venv, `.factory-reqs-${stamp}`);
      expect(win).toBe(`(if not exist "${winStamp}" (rmdir /s /q "${venv}" 2>nul & python -m venv "${venv}")) && "${join(venv, "Scripts", "python.exe")}" -m pip install -q -e . -r requirements-dev.txt pytest ruff && type nul > "${winStamp}"`);
    }
  });

  it("leaves npm-workspace packages to the root's scripts", () => {
    const ws = repo({
      "package.json": JSON.stringify({ workspaces: ["packages/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
      "packages/a/package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    });
    const p = analyzeRepo(ws);
    expect(p.projects.map((x) => x.dir)).toEqual([""]);
    expect(p.commands.map((c) => c.id).sort()).toEqual(["install", "test"]);
  });

  it("keeps single-project repos unchanged: ids are plain kinds, run at the root", () => {
    const ws = repo({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "a.test.js": "" });
    expect(analyzeRepo(ws).commands).toEqual([{ id: "test", kind: "test", command: "npm test", source: "package.json#scripts.test", cwd: "", stack: "node" }]);
  });

  it("describes commands for a Linux container when asked, even on a Windows host", () => {
    const ws = repo({ "backend/pyproject.toml": "[project]\nname='b'\n[tool.ruff]\n", "backend/uv.lock": "", "backend/tests/test_a.py": "", "web/package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
    const p = analyzeRepo(ws, { toolDir: "/tools", platform: "linux", uv: true });
    const test = p.commands.find((c) => c.id === "backend:test")!;
    expect(test).toMatchObject({ command: "uv run --frozen pytest -q", cwd: "backend", stack: "uv", env: { UV_PROJECT_ENVIRONMENT: "/tools/venv-backend" } });
    expect(p.commands.find((c) => c.id === "web:test")?.stack).toBe("node");
  });
});
