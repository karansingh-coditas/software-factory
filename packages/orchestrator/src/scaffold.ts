/**
 * New projects (BLUEPRINT §8 "New projects"): a fixed catalog of starting points. The Architect agent only
 * CHOOSES one; the files come from here (small, reviewed templates) or from an official generator run
 * in the sandbox — never from LLM-written boilerplate. Every template ships a smoke test, so the scaffold
 * must install, build and pass its checks before any task work starts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Template {
  id: string;
  label: string;
  stack: "node" | "python" | "go";
  /** When to pick it (shown to the Architect and to the user in a decision question). */
  description: string;
  /** Official generator commands, run in the sandbox with network (install phase), in order. */
  generator?: () => string[];
  files: (p: { name: string; pkg: string; description: string }) => Record<string, string>;
}

const nodeGitignore = "node_modules/\ndist/\ncoverage/\n.env\n";
const pyGitignore = "__pycache__/\n*.egg-info/\n.venv/\n.pytest_cache/\ndist/\nbuild/\n.env\n";

const readme = (name: string, description: string, dev: string) => `# ${name}\n\n${description}\n\n## Development\n\n\`\`\`sh\n${dev}\n\`\`\`\n`;

export const TEMPLATES: Template[] = [
  {
    id: "node-lib",
    label: "Node.js library (ES modules, node:test, no dependencies)",
    stack: "node",
    description: "A JavaScript/Node.js library, CLI or set of utilities. Zero dependencies; tests with the built-in node:test runner.",
    files: ({ name, description }) => ({
      "package.json": JSON.stringify({ name, version: "0.1.0", description, type: "module", main: "src/index.js", scripts: { test: "node --test" }, engines: { node: ">=20" } }, null, 2) + "\n",
      "src/index.js": 'export function hello(name = "world") {\n  return `Hello, ${name}!`;\n}\n',
      "test/index.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { hello } from "../src/index.js";\n\ntest("hello greets", () => {\n  assert.equal(hello("factory"), "Hello, factory!");\n});\n',
      ".gitignore": nodeGitignore,
      "README.md": readme(name, description, "npm test"),
    }),
  },
  {
    id: "node-api",
    label: "Node.js HTTP API (node:http, node:test, no dependencies)",
    stack: "node",
    description: "A small JSON HTTP API/service in Node.js without a framework. Has GET /health and a router to extend.",
    files: ({ name, description }) => ({
      "package.json": JSON.stringify({ name, version: "0.1.0", description, type: "module", main: "src/server.js", scripts: { start: "node src/server.js", test: "node --test" }, engines: { node: ">=20" } }, null, 2) + "\n",
      "src/app.js": `/** Routes: "METHOD /path" -> handler(req) returning { status, body }. */
const routes = {
  "GET /health": () => ({ status: 200, body: { status: "ok" } }),
};

export function createApp() {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handler = routes[\`\${req.method} \${url.pathname}\`];
    const { status, body } = handler ? await handler(req) : { status: 404, body: { error: "Not found" } };
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
}
`,
      "src/server.js": 'import { createServer } from "node:http";\nimport { createApp } from "./app.js";\n\nconst port = Number(process.env.PORT ?? 3000);\ncreateServer(createApp()).listen(port, () => console.log(`listening on http://localhost:${port}`));\n',
      "test/app.test.js": `import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";

async function withServer(fn) {
  const server = createServer(createApp());
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    return await fn(\`http://127.0.0.1:\${server.address().port}\`);
  } finally {
    server.close();
  }
}

test("GET /health returns ok", () =>
  withServer(async (base) => {
    const res = await fetch(\`\${base}/health\`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  }));

test("unknown routes return 404", () =>
  withServer(async (base) => {
    assert.equal((await fetch(\`\${base}/nope\`)).status, 404);
  }));
`,
      ".gitignore": nodeGitignore,
      "README.md": readme(name, description, "npm test\nnpm start"),
    }),
  },
  {
    id: "vite-react-ts",
    label: "React + TypeScript web app (official Vite generator)",
    stack: "node",
    description: "A browser front-end / single-page web application with React and TypeScript, scaffolded by create-vite.",
    generator: () => ["npm create vite@6 . -- --template react-ts", "npm install"],
    files: () => ({}),
  },
  {
    id: "python-lib",
    label: "Python package (pyproject, src layout, pytest)",
    stack: "python",
    description: "A Python library, script collection or CLI. src/ layout, tests with pytest.",
    files: ({ name, pkg, description }) => ({
      "pyproject.toml": `[project]
name = "${name}"
version = "0.1.0"
description = "${description.replace(/"/g, "'")}"
requires-python = ">=3.10"
dependencies = []

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[tool.setuptools.packages.find]
where = ["src"]

[tool.pytest.ini_options]
testpaths = ["tests"]
pythonpath = ["src"]
`,
      [`src/${pkg}/__init__.py`]: 'def hello(name: str = "world") -> str:\n    return f"Hello, {name}!"\n',
      "tests/test_smoke.py": `from ${pkg} import hello\n\n\ndef test_hello():\n    assert hello("factory") == "Hello, factory!"\n`,
      "requirements-dev.txt": "pytest>=8\n",
      ".gitignore": pyGitignore,
      "README.md": readme(name, description, "python -m venv .venv && .venv/bin/pip install -e . -r requirements-dev.txt\npytest"),
    }),
  },
  {
    id: "python-fastapi",
    label: "Python HTTP API (FastAPI, pytest)",
    stack: "python",
    description: "A Python JSON HTTP API/backend service with FastAPI. Has GET /health; tests use FastAPI's TestClient.",
    files: ({ name, pkg, description }) => ({
      "pyproject.toml": `[project]
name = "${name}"
version = "0.1.0"
description = "${description.replace(/"/g, "'")}"
requires-python = ">=3.10"
dependencies = ["fastapi>=0.110", "uvicorn>=0.29"]

[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[tool.setuptools.packages.find]
where = ["src"]

[tool.pytest.ini_options]
testpaths = ["tests"]
pythonpath = ["src"]
`,
      [`src/${pkg}/__init__.py`]: "",
      [`src/${pkg}/app.py`]: 'from fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get("/health")\ndef health() -> dict[str, str]:\n    return {"status": "ok"}\n',
      "tests/test_app.py": `from fastapi.testclient import TestClient\n\nfrom ${pkg}.app import app\n\nclient = TestClient(app)\n\n\ndef test_health():\n    response = client.get("/health")\n    assert response.status_code == 200\n    assert response.json() == {"status": "ok"}\n`,
      "requirements-dev.txt": "pytest>=8\nhttpx>=0.27\n",
      ".gitignore": pyGitignore,
      "README.md": readme(name, description, `pip install -e . -r requirements-dev.txt\npytest\nuvicorn ${pkg}.app:app --reload`),
    }),
  },
  {
    id: "go-module",
    label: "Go module (standard library, go test)",
    stack: "go",
    description: "A Go library, CLI or service using only the standard library.",
    files: ({ name, pkg }) => ({
      "go.mod": `module ${name}\n\ngo 1.22\n`,
      [`${pkg}.go`]: `package ${pkg}\n\nimport "fmt"\n\n// Hello returns a greeting.\nfunc Hello(name string) string {\n\treturn fmt.Sprintf("Hello, %s!", name)\n}\n`,
      [`${pkg}_test.go`]: `package ${pkg}\n\nimport "testing"\n\nfunc TestHello(t *testing.T) {\n\tif got := Hello("factory"); got != "Hello, factory!" {\n\t\tt.Fatalf("got %q", got)\n\t}\n}\n`,
      ".gitignore": "/bin/\n.env\n",
      "README.md": `# ${name}\n\n## Development\n\n\`\`\`sh\ngo test ./...\n\`\`\`\n`,
    }),
  },
];

export const templateById = (id: string) => TEMPLATES.find((t) => t.id === id);

/** npm/pyproject-safe project name and an identifier-safe package name. */
export function projectNames(raw: string): { name: string; pkg: string } {
  const name = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "app";
  const pkg = name.replace(/-/g, "_").replace(/^(\d)/, "_$1");
  return { name, pkg };
}

/** Write a template's files into the workspace. Returns the written paths. */
export function writeTemplate(ws: string, t: Template, p: { name: string; pkg: string; description: string }): string[] {
  const files = t.files(p);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(ws, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return Object.keys(files);
}
