/**
 * Retrieval benchmark (deterministic): for each query, which gold files make it into the code section of
 * the context at a given budget — P1 keyword selection vs the P2 map-ranked pack.
 */
import { readFileSync } from "node:fs";
import { buildContextPack, buildRepoKnowledge, selectContext } from "@factory/agents";
import { analyzeRepo } from "@factory/repo-intel";

export interface RetrievalSet {
  description: string;
  include?: string[];
  exclude?: string[];
  queries: { q: string; gold: string[] }[];
}

export interface RetrievalRow {
  query: string;
  strategy: "keyword" | "map";
  budgetChars: number;
  recall: number;
  missed: string[];
  files: number;
}

export async function runRetrievalBenchmark(ws: string, setPath: string, budgets: number[], cacheDir?: string): Promise<RetrievalRow[]> {
  const set = JSON.parse(readFileSync(setPath, "utf8")) as RetrievalSet;
  const full = analyzeRepo(ws);
  const keep = (f: string) => (!set.include?.length || set.include.some((p) => f.startsWith(p))) && !set.exclude?.some((p) => f.includes(p));
  const profile = { ...full, files: full.files.filter(keep), fileCount: full.files.filter(keep).length };
  const rk = await buildRepoKnowledge(ws, profile, cacheDir);
  const rows: RetrievalRow[] = [];
  for (const { q, gold } of set.queries) {
    for (const budget of budgets) {
      const kw = selectContext(ws, profile, q, budget).files.map((f) => f.path);
      const mp = buildContextPack(ws, rk, { query: q, budgetChars: budget }).files.map((f) => f.path);
      for (const [strategy, got] of [["keyword", kw], ["map", mp]] as const) {
        const found = gold.filter((g) => got.includes(g));
        rows.push({ query: q, strategy, budgetChars: budget, recall: found.length / gold.length, missed: gold.filter((g) => !got.includes(g)), files: got.length });
      }
    }
  }
  return rows;
}

export function summarize(rows: RetrievalRow[]): string {
  const lines: string[] = [];
  const budgets = [...new Set(rows.map((r) => r.budgetChars))];
  for (const b of budgets) {
    lines.push(`budget ${b} chars`);
    for (const s of ["keyword", "map"] as const) {
      const rs = rows.filter((r) => r.budgetChars === b && r.strategy === s);
      const mean = rs.reduce((a, r) => a + r.recall, 0) / rs.length;
      const full = rs.filter((r) => r.recall === 1).length;
      lines.push(`  ${s.padEnd(8)} mean recall ${(mean * 100).toFixed(0).padStart(3)}%   all gold found in ${full}/${rs.length} queries`);
    }
  }
  return lines.join("\n");
}
