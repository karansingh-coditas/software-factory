import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeRepo,
  bm25,
  buildGraph,
  buildLexicalIndex,
  buildSymbolIndex,
  detectConventions,
  neighborhoodRank,
  renderRepoMap,
  sliceFile,
  stem,
  tokenize,
  type RepoGraph,
} from "../src/index.ts";

const SHOP = resolve(__dirname, "../../../eval/repos/node-shop");

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-k-"));
  for (const [p, c] of Object.entries(files)) {
    const full = join(dir, p);
    execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(require("path").dirname(${JSON.stringify(full)}),{recursive:true})`]);
    writeFileSync(full, c);
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

function shop(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "sf-shop-")), "node-shop");
  cpSync(SHOP, dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

describe("symbol index", () => {
  it("extracts JS API: exported functions, factory-object methods, classes; skips locals", async () => {
    const ws = repo({
      "a.js": [
        'import { x } from "./b.js";',
        "export function createNotifier() {",
        "  const sent = [];",
        "  function helper() {}",
        "  return { notify(event) { sent.push(event); }, get: (k) => k };",
        "}",
        "export const area = (r) => r * r;",
        "class Box { open() {} }",
      ].join("\n"),
    });
    const idx = await buildSymbolIndex(ws, ["a.js"]);
    const defs = idx.files.get("a.js")!.defs.map((d) => `${d.kind}:${d.container ? `${d.container}.` : ""}${d.name}`);
    expect(defs).toEqual(expect.arrayContaining(["function:createNotifier", "method:createNotifier.notify", "method:createNotifier.get", "function:area", "class:Box", "method:Box.open"]));
    expect(defs.some((d) => d.includes("helper") || d.includes("sent"))).toBe(false);
    expect(idx.files.get("a.js")!.imports).toEqual(["./b.js"]);
  });

  it("extracts TypeScript types and Python classes/imports", async () => {
    const ws = repo({
      "t.ts": "export interface User { id: string }\nexport type Id = string;\nexport enum Color { Red }\nexport class Repo { find(id: Id): User | undefined { return undefined; } }\n",
      "m.py": "from .util import helper\nimport os.path\n\nLIMIT = 3\n\nclass Store:\n    def add(self, x):\n        def inner():\n            pass\n        return helper(x)\n",
    });
    const idx = await buildSymbolIndex(ws, ["t.ts", "m.py"]);
    expect(idx.files.get("t.ts")!.defs.map((d) => `${d.kind}:${d.name}`)).toEqual(["interface:User", "type:Id", "enum:Color", "class:Repo", "method:find"]);
    const py = idx.files.get("m.py")!;
    expect(py.defs.map((d) => `${d.kind}:${d.container ? `${d.container}.` : ""}${d.name}`)).toEqual(["variable:LIMIT", "class:Store", "method:Store.add"]);
    expect([...py.imports].sort()).toEqual([".util", "os.path"]);
  });

  it("caches parse results by content hash", async () => {
    const ws = repo({ "a.js": "export function f() {}\n" });
    const cacheDir = mkdtempSync(join(tmpdir(), "sf-cache-"));
    expect((await buildSymbolIndex(ws, ["a.js"], { cacheDir })).stats).toMatchObject({ parsed: 1, cached: 0 });
    expect((await buildSymbolIndex(ws, ["a.js"], { cacheDir })).stats).toMatchObject({ parsed: 0, cached: 1 });
    writeFileSync(join(ws, "a.js"), "export function g() {}\n");
    const third = await buildSymbolIndex(ws, ["a.js"], { cacheDir });
    expect(third.stats.parsed).toBe(1);
    expect(third.files.get("a.js")!.defs[0]!.name).toBe("g");
  });
});

describe("graph and ranking", () => {
  it("links imports and dependency-injected method calls in node-shop", async () => {
    const ws = shop();
    const p = analyzeRepo(ws);
    const g = buildGraph(ws, await buildSymbolIndex(ws, p.files), p.files);
    const out = (f: string) => [...(g.out.get(f)?.keys() ?? [])];
    expect(out("src/services/pricing.js")).toEqual(expect.arrayContaining(["src/services/shipping.js", "src/services/discounts.js", "src/services/tax.js"]));
    // orderService only receives notifier/inventory by injection; the edges come from notify()/reserve() references.
    expect(out("src/services/orderService.js")).toEqual(expect.arrayContaining(["src/services/notifier.js", "src/services/inventoryService.js", "src/util/dates.js"]));
  });

  it("neighborhoodRank lends to a focused seed's helpers more than a hub lends to everything", () => {
    const g: RepoGraph = { nodes: ["seed", "helper", "hub", ...Array.from({ length: 10 }, (_, i) => `m${i}`)], out: new Map() };
    g.out.set("seed", new Map([["helper", 2]]));
    g.out.set("hub", new Map(Array.from({ length: 10 }, (_, i) => [`m${i}`, 2] as [string, number])));
    const ranked = neighborhoodRank(g, [{ path: "seed", weight: 10, why: "" }, { path: "hub", weight: 8, why: "" }]);
    const score = (p: string) => ranked.find((r) => r.path === p)!.score;
    expect(score("helper")).toBeGreaterThan(score("m0") * 3);
  });

  it("renders a budgeted map and slices large files around focus symbols", async () => {
    const big = ["import x from './x.js';", ...Array.from({ length: 200 }, (_, i) => `export function f${i}() {\n  return ${i};\n}`)].join("\n");
    const ws = repo({ "big.js": big });
    const idx = await buildSymbolIndex(ws, ["big.js"]);
    const map = renderRepoMap(idx, [{ path: "big.js", score: 1 }], 300);
    expect(map.text.length).toBeLessThanOrEqual(300);
    const slice = sliceFile(ws, idx.files.get("big.js")!, new Set(["f150"]), 2000);
    expect(slice).toContain("export function f150()");
    expect(slice).toContain("import x from");
    expect(slice).not.toContain("export function f20()\n");
    expect(slice.length).toBeLessThanOrEqual(2000);
  });
});

describe("lexical retrieval", () => {
  it("splits identifiers and stems related words together", () => {
    expect(tokenize("couponDiscount VIP_DISCOUNT_RATE")).toEqual(["coupon", "discount", "vip", "discount", "rat"]);
    expect(["notification", "notifier", "notify", "notifies"].map(stem)).toEqual(["notif", "notif", "notif", "notif"]);
    expect(stem("classification")).toBe(stem("classify"));
    expect(new Set(["expired", "expires"].map(stem)).size).toBe(1);
    expect(stem("getting")).toBe("get");
  });

  it("ranks the file that owns the vocabulary first", () => {
    const ws = shop();
    const idx = buildLexicalIndex(ws, analyzeRepo(ws).files.filter((f) => f.startsWith("src/")));
    const top = [...bm25(idx, "Expired promo coupon codes are still accepted").entries()].sort((a, b) => b[1] - a[1])[0]![0];
    expect(top).toBe("src/services/discounts.js");
  });
});

describe("conventions", () => {
  it("describes node-shop's style as facts", async () => {
    const ws = shop();
    const p = analyzeRepo(ws);
    const facts = detectConventions(ws, p, await buildSymbolIndex(ws, p.files)).facts.join("\n");
    expect(facts).toMatch(/ES modules/);
    expect(facts).toMatch(/include the file extension/);
    expect(facts).toMatch(/double quotes/);
    expect(facts).toMatch(/semicolons/);
    expect(facts).toMatch(/2 spaces/);
    expect(facts).toMatch(/node:test/);
    expect(facts).toMatch(/camelCase/);
  });
});
