/**
 * Repo map (BLUEPRINT §6.1): a file dependency graph from imports + symbol references, ranked with
 * personalised PageRank around the task, rendered as a compact "file → key symbols" outline.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isTestFile } from "./index.ts";
import type { FileSymbols, SymbolIndex } from "./symbols.ts";

export interface RepoGraph {
  nodes: string[];
  /** from → (to → weight). "from depends on to". */
  out: Map<string, Map<string, number>>;
}

const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function addEdge(g: RepoGraph, from: string, to: string, w: number) {
  if (from === to) return;
  const m = g.out.get(from) ?? new Map<string, number>();
  m.set(to, (m.get(to) ?? 0) + w);
  g.out.set(from, m);
}

/** Resolve an import specifier to a repository file, or undefined for external packages. */
export function resolveImport(from: FileSymbols, spec: string, fileSet: Set<string>, goModule?: string): string[] {
  const dir = posix.dirname(from.path);
  const pick = (cands: string[]) => cands.filter((c) => fileSet.has(c));

  if (from.lang === "javascript" || from.lang === "typescript" || from.lang === "tsx") {
    if (!spec.startsWith(".")) return [];
    const base = posix.normalize(posix.join(dir, spec));
    const noExt = base.replace(/\.(m|c)?jsx?$/, ""); // "./util.js" may point at util.ts
    const cands = [base, ...JS_EXTS.map((e) => noExt + e), ...JS_EXTS.map((e) => `${base}/index${e}`)];
    return pick(cands).slice(0, 1);
  }
  if (from.lang === "python") {
    let modPath: string;
    let baseDir = "";
    if (spec.startsWith(".")) {
      const dots = /^\.+/.exec(spec)![0].length;
      baseDir = dir;
      for (let i = 1; i < dots; i++) baseDir = posix.dirname(baseDir);
      modPath = spec.slice(dots).replace(/\./g, "/");
    } else {
      modPath = spec.replace(/\./g, "/");
    }
    const roots = baseDir ? [baseDir] : ["", "src", dir];
    const cands = roots.flatMap((r) => {
      const p = r && r !== "." ? `${r}/${modPath}` : modPath;
      return [`${p}.py`, `${p}/__init__.py`].map((x) => x.replace(/^\/+|\/\/+/g, (m) => (m.length > 1 ? "/" : "")));
    });
    return pick(cands).slice(0, 1);
  }
  if (from.lang === "go" && goModule && spec.startsWith(goModule)) {
    const pkgDir = spec.slice(goModule.length).replace(/^\//, "");
    return [...fileSet].filter((f) => f.endsWith(".go") && posix.dirname(f) === (pkgDir || "."));
  }
  if (from.lang === "java") {
    const suffix = `${spec.replace(/\./g, "/")}.java`;
    return [...fileSet].filter((f) => f.endsWith(suffix)).slice(0, 1);
  }
  return [];
}

function goModuleName(ws: string): string | undefined {
  const p = join(ws, "go.mod");
  return existsSync(p) ? /^module\s+(\S+)/m.exec(readFileSync(p, "utf8"))?.[1] : undefined;
}

export function buildGraph(ws: string, index: SymbolIndex, allFiles: readonly string[]): RepoGraph {
  const g: RepoGraph = { nodes: [...allFiles], out: new Map() };
  const fileSet = new Set(allFiles);
  const goModule = goModuleName(ws);
  for (const fs of index.files.values()) {
    for (const spec of fs.imports) for (const target of resolveImport(fs, spec, fileSet, goModule)) addEdge(g, fs.path, target, 2);
    // Reference edges: identifiers this file uses that another file defines. Common names carry little signal.
    for (const ref of fs.refs) {
      const definers = index.definers.get(ref);
      if (!definers || definers.length > 4) continue;
      const w = 1 / definers.length;
      for (const d of definers) addEdge(g, fs.path, d, w);
    }
  }
  return g;
}

/**
 * Personalised PageRank. Rank flows along dependencies (A → what A uses) and, at half weight, back
 * to dependants (callers and tests of a seed are relevant too).
 */
export function pageRank(g: RepoGraph, personalization: Map<string, number>, iterations = 40, damping = 0.85): Map<string, number> {
  const nodes = g.nodes;
  const idx = new Map(nodes.map((n, i) => [n, i]));
  const n = nodes.length;
  if (n === 0) return new Map();
  const adj: { to: number; w: number }[][] = nodes.map(() => []);
  for (const [from, m] of g.out) {
    const fi = idx.get(from);
    if (fi === undefined) continue;
    for (const [to, w] of m) {
      const ti = idx.get(to);
      if (ti === undefined) continue;
      adj[fi]!.push({ to: ti, w });
      adj[ti]!.push({ to: fi, w: w * 0.5 });
    }
  }
  const outSum = adj.map((es) => es.reduce((s, e) => s + e.w, 0));
  let pTotal = 0;
  for (const v of personalization.values()) pTotal += v;
  const p = new Float64Array(n);
  if (pTotal > 0) for (const [f, v] of personalization) { const i = idx.get(f); if (i !== undefined) p[i] = v / pTotal; }
  else p.fill(1 / n);

  let r = Float64Array.from(p);
  for (let it = 0; it < iterations; it++) {
    const next = new Float64Array(n);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      if (outSum[i] === 0) { dangling += r[i]!; continue; }
      for (const e of adj[i]!) next[e.to] = next[e.to]! + (damping * r[i]! * e.w) / outSum[i]!;
    }
    for (let i = 0; i < n; i++) next[i] = next[i]! + (1 - damping) * p[i]! + damping * dangling * p[i]!;
    r = next;
  }
  return new Map(nodes.map((node, i) => [node, r[i]!]));
}

export interface Seed {
  path: string;
  weight: number;
  why: string;
}

/** Turn task keywords into PageRank seeds: file names, symbol names, explicit paths. */
export function seedsFromKeywords(index: SymbolIndex, files: readonly string[], keywords: readonly string[]): Seed[] {
  const seeds = new Map<string, Seed>();
  const bump = (path: string, w: number, why: string) => {
    const s = seeds.get(path);
    if (s) { s.weight += w; if (!s.why.includes(why)) s.why += `, ${why}`; }
    else seeds.set(path, { path, weight: w, why });
  };
  const lowerDefs = new Map<string, string[]>();
  for (const [name, defs] of index.definers) {
    const k = name.toLowerCase();
    lowerDefs.set(k, [...(lowerDefs.get(k) ?? []), ...defs]);
  }
  for (const kw of keywords) {
    const k = kw.toLowerCase();
    for (const f of files) {
      const lf = f.toLowerCase();
      const stem = posix.basename(lf).replace(/\.[^.]+$/, "");
      if (lf === k || lf.endsWith(`/${k}`)) bump(f, 10, `path ${kw}`);
      else if (stem === k || stem.replace(/[_-]/g, "") === k.replace(/[_-]/g, "")) bump(f, 4, `file ${kw}`);
      else if (k.length >= 4 && lf.includes(k)) bump(f, 1, `path~${kw}`);
    }
    const definers = lowerDefs.get(k);
    if (definers && definers.length <= 6) for (const f of definers) bump(f, 6 / definers.length, `defines ${kw}`);
  }
  return [...seeds.values()].sort((a, b) => b.weight - a.weight);
}

export interface RankedFile {
  path: string;
  score: number;
}

export function rankFiles(g: RepoGraph, seeds: readonly Seed[], opts: { includeTests?: boolean; damping?: number } = {}): RankedFile[] {
  const pers = new Map<string, number>();
  for (const s of seeds) pers.set(s.path, (pers.get(s.path) ?? 0) + s.weight);
  const ranks = pageRank(g, pers, 40, opts.damping ?? 0.85);
  return [...ranks.entries()]
    .filter(([p]) => opts.includeTests !== false || !isTestFile(p))
    .map(([path, score]) => ({ path, score }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

/**
 * One-hop neighbourhood ranking for code selection. Each seed keeps its weight, lends `forward` of it
 * to its own dependencies (proportionally to edge strength) and `backward` to its callers. Unlike global
 * PageRank, wiring hubs that touch everything (app.ts, index.ts) cannot accumulate rank from afar.
 * Unseeded files follow, ordered by their in-degree, so the map still shows the repository's core.
 */
export function neighborhoodRank(g: RepoGraph, seeds: readonly Seed[], opts: { forward?: number; backward?: number } = {}): RankedFile[] {
  const forward = opts.forward ?? 0.6;
  const backward = opts.backward ?? 0.2;
  const base = new Map<string, number>();
  for (const s of seeds) base.set(s.path, (base.get(s.path) ?? 0) + s.weight);

  const incoming = new Map<string, Map<string, number>>();
  for (const [from, m] of g.out) {
    for (const [to, w] of m) {
      const inc = incoming.get(to) ?? new Map<string, number>();
      inc.set(from, w);
      incoming.set(to, inc);
    }
  }
  const score = new Map(base);
  const add = (p: string, v: number) => score.set(p, (score.get(p) ?? 0) + v);
  const topSeed = Math.max(0, ...base.values());
  // A file's lending is split over its edges; up to SPREAD strong edges each receive a full share, so a
  // focused module lends fully to its few helpers while a hub importing 12 modules lends each a sliver.
  const SPREAD = 3;
  for (const [s, w] of base) {
    if (w < 0.3 * topSeed) continue; // only strong seeds lend
    const outs = g.out.get(s);
    if (outs?.size) {
      const total = [...outs.values()].reduce((a, b) => a + b, 0);
      const max = Math.max(...outs.values());
      for (const [t, e] of outs) add(t, forward * w * Math.min(e / max, (SPREAD * e) / total));
    }
    const ins = incoming.get(s);
    if (ins?.size) {
      const total = [...ins.values()].reduce((a, b) => a + b, 0);
      const max = Math.max(...ins.values());
      for (const [c, e] of ins) add(c, backward * w * Math.min(e / max, (SPREAD * e) / total));
    }
  }
  const scored = [...score.entries()].map(([path, sc]) => ({ path, score: sc })).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const inDegree = (p: string) => incoming.get(p)?.size ?? 0;
  const rest = g.nodes.filter((p) => !score.has(p)).sort((a, b) => inDegree(b) - inDegree(a) || a.localeCompare(b)).map((path) => ({ path, score: 0 }));
  return [...scored, ...rest];
}

/** Render ranked files with their key definitions, within a character budget. */
export function renderRepoMap(index: SymbolIndex, ranked: readonly RankedFile[], budgetChars: number): { text: string; files: string[] } {
  const parts: string[] = [];
  const files: string[] = [];
  let used = 0;
  for (const { path } of ranked) {
    const fs = index.files.get(path);
    const defs = fs ? fs.defs.filter((d) => d.exported || d.kind === "class" || d.kind === "method").slice(0, 25) : [];
    const lines = defs.map((d) => `  ${d.line}: ${d.signature}`);
    const block = `${path}${fs ? ` (${fs.lines} lines)` : ""}\n${lines.join("\n")}`.trimEnd();
    if (used + block.length + 1 > budgetChars) {
      if (used + path.length + 1 <= budgetChars) {
        parts.push(path);
        files.push(path);
        used += path.length + 1;
        continue;
      }
      break;
    }
    parts.push(block);
    files.push(path);
    used += block.length + 1;
  }
  return { text: parts.join("\n"), files };
}

/**
 * The parts of a large file worth showing: its import block plus the definitions whose names match
 * `focus`. Returned as "lines a-b" slices so agents know where they are.
 */
export function sliceFile(ws: string, fs: FileSymbols, focus: ReadonlySet<string>, maxChars: number): string {
  const source = readFileSync(join(ws, fs.path), "utf8");
  const lines = source.split("\n");
  if (source.length <= maxChars) return source;
  const ranges: [number, number][] = [];
  const firstDef = fs.defs.length ? Math.min(...fs.defs.map((d) => d.line)) : lines.length;
  ranges.push([1, Math.min(firstDef - 1, 30)]);
  for (const d of fs.defs) {
    if (focus.has(d.name.toLowerCase()) || (d.container && focus.has(d.container.toLowerCase()))) ranges.push([d.line, d.endLine]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else if (r[1] >= r[0]) merged.push([...r]);
  }
  const outline = fs.defs.filter((d) => !d.container).map((d) => `${d.line}: ${d.signature}`).join("\n");
  let out = `(large file: ${lines.length} lines; showing imports and relevant definitions)\n`;
  for (const [a, b] of merged) {
    const chunk = `--- lines ${a}-${b} ---\n${lines.slice(a - 1, b).join("\n")}\n`;
    if (out.length + chunk.length > maxChars) break;
    out += chunk;
  }
  if (out.length + outline.length < maxChars) out += `--- outline ---\n${outline}\n`;
  return out;
}

export const _internal = { dirname };
