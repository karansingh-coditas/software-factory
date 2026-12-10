/**
 * Context pack v2 (BLUEPRINT §7.1): deterministic, budgeted context for one agent invocation.
 *   orientation  — conventions (facts the code must follow)
 *   code         — targets and top-ranked files, whole if small, symbol slices if large
 *   map          — "file → key symbols" outline of the next most relevant files
 * Ranking: personalised PageRank over the import/reference graph, seeded from task keywords and from
 * explicit targets (e.g. the Explorer's answer).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  bm25,
  buildGraph,
  buildLexicalIndex,
  buildSymbolIndex,
  detectConventions,
  isTestFile,
  neighborhoodRank,
  renderConventions,
  renderRepoMap,
  seedsFromKeywords,
  sliceFile,
  type Conventions,
  type LexicalIndex,
  type RepoGraph,
  type RepoProfile,
  type Seed,
  type SymbolIndex,
} from "@factory/repo-intel";
import { extractKeywords } from "./context.ts";

export interface RepoKnowledge {
  profile: RepoProfile;
  index: SymbolIndex;
  graph: RepoGraph;
  conventions: Conventions;
  lexical: LexicalIndex;
}

/** Index, graph and conventions for a workspace. Symbol parsing is cached by content hash in cacheDir. */
export async function buildRepoKnowledge(ws: string, profile: RepoProfile, cacheDir?: string): Promise<RepoKnowledge> {
  const index = await buildSymbolIndex(ws, profile.files, cacheDir ? { cacheDir } : {});
  const graph = buildGraph(ws, index, profile.files);
  const conventions = detectConventions(ws, profile, index);
  const lexical = buildLexicalIndex(ws, profile.files);
  return { profile, index, graph, conventions, lexical };
}

export interface PackFile {
  path: string;
  content: string;
  /** "target" files were named explicitly; "ranked" came from the map. */
  origin: "target" | "ranked";
  sliced: boolean;
}

export interface ContextPackV2 {
  orientation: string;
  files: PackFile[];
  map: string;
  mapFiles: string[];
  seeds: Seed[];
  chars: number;
}

export interface PackOptions {
  query: string;
  budgetChars: number;
  /** Files named by the Explorer or the plan; always considered first. */
  targets?: readonly string[];
  related?: readonly string[];
  maxFiles?: number;
}

/** Repo map for orientation (e.g. the Explorer): the most relevant files and their key definitions, no code. */
export function buildRepoMapText(rk: RepoKnowledge, query: string, budgetChars: number): { text: string; files: string[] } {
  const keywords = extractKeywords(query);
  const lexical = [...bm25(rk.lexical, query).entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const top = lexical[0]?.[1] ?? 1;
  const seeds: Seed[] = [
    ...lexical.filter(([, s]) => s >= 0.1 * top).map(([path, s]) => ({ path, weight: (10 * s) / top, why: "text match" })),
    ...seedsFromKeywords(rk.index, rk.profile.files, keywords),
  ];
  return renderRepoMap(rk.index, neighborhoodRank(rk.graph, seeds), budgetChars);
}

export function buildContextPack(ws: string, rk: RepoKnowledge, opts: PackOptions): ContextPackV2 {
  const keywords = extractKeywords(opts.query);
  // Lexical relevance (BM25, normalised so the best file scores 10) plus exact symbol/path matches.
  const lexical = [...bm25(rk.lexical, opts.query).entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const top = lexical[0]?.[1] ?? 1;
  const seeds: Seed[] = [
    ...lexical.filter(([, s]) => s >= 0.2 * top).map(([path, s]) => ({ path, weight: (10 * s) / top, why: "text match" })),
    ...seedsFromKeywords(rk.index, rk.profile.files, keywords),
  ];
  const known = new Set(rk.profile.files);
  const explicit: Seed[] = [
    ...(opts.targets ?? []).filter((p) => known.has(p)).map((path) => ({ path, weight: 25, why: "target" })),
    ...(opts.related ?? []).filter((p) => known.has(p)).map((path) => ({ path, weight: 8, why: "related" })),
  ];
  const allSeeds = [...explicit, ...seeds];
  // Seeds dominate; the graph lifts their direct dependencies (helpers) and, weakly, their callers.
  const ranked = neighborhoodRank(rk.graph, allSeeds);

  const orientation = renderConventions(rk.conventions);
  const codeBudget = Math.floor(opts.budgetChars * 0.65);
  const mapBudget = Math.floor(opts.budgetChars * 0.3) - orientation.length;
  const perFileMax = Math.max(2500, Math.floor(codeBudget * 0.45));
  const focus = new Set(keywords.map((k) => k.toLowerCase()));

  const order: { path: string; origin: PackFile["origin"] }[] = [];
  const pushUnique = (path: string, origin: PackFile["origin"]) => {
    if (!order.some((o) => o.path === path)) order.push({ path, origin });
  };
  for (const t of opts.targets ?? []) if (known.has(t)) pushUnique(t, "target");
  // Top-ranked source files, then the single most relevant test file (to show test style).
  let testsAdded = 0;
  for (const { path } of ranked) {
    if (!rk.index.files.has(path) && !/\.(json|toml|ya?ml|md)$/.test(path)) continue;
    if (isTestFile(path)) {
      if (testsAdded >= 1) continue;
      testsAdded++;
    }
    pushUnique(path, "ranked");
    if (order.length >= (opts.maxFiles ?? 16) + 4) break;
  }

  const files: PackFile[] = [];
  let used = 0;
  for (const { path, origin } of order) {
    if (files.length >= (opts.maxFiles ?? 16)) break;
    let content: string;
    try {
      content = readFileSync(join(ws, path), "utf8");
    } catch {
      continue;
    }
    let sliced = false;
    if (content.length > perFileMax) {
      const fs = rk.index.files.get(path);
      if (!fs) continue;
      content = sliceFile(ws, fs, focus, perFileMax);
      sliced = true;
    }
    if (used + content.length > codeBudget) {
      if (origin === "target") {
        // Targets must appear even when the budget is tight: fall back to a slice.
        const fs = rk.index.files.get(path);
        if (!fs) continue;
        content = sliceFile(ws, fs, focus, Math.max(1500, codeBudget - used));
        sliced = true;
        if (used + content.length > codeBudget + 1500) continue;
      } else continue;
    }
    files.push({ path, content, origin, sliced });
    used += content.length;
  }

  const shown = new Set(files.map((f) => f.path));
  const rest = ranked.filter((r) => !shown.has(r.path));
  const map = renderRepoMap(rk.index, rest, Math.max(800, mapBudget));
  return { orientation, files, map: map.text, mapFiles: map.files, seeds: allSeeds.slice(0, 12), chars: orientation.length + used + map.text.length };
}

export function renderContextPack(pack: ContextPackV2): string {
  const code = pack.files.length
    ? pack.files.map((f) => `### ${f.path}${f.sliced ? " (excerpt)" : ""}\n\`\`\`\n${f.content.replace(/\n$/, "")}\n\`\`\``).join("\n\n")
    : "(No files selected. Use find/grep/read to locate the relevant code.)";
  return `## Conventions in this repository\n${pack.orientation || "- (none detected)"}\n\n## Relevant files\n${code}\n\n## Other related files (outline: line: signature)\n${pack.map || "(none)"}`;
}
