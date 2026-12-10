/**
 * P1 context selection: deterministic keyword retrieval into a character budget (BLUEPRINT §7.1, simplified).
 * P2 replaces this with the symbol index + personalised repo map.
 */
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileSize, isTestFile, type RepoProfile } from "@factory/repo-intel";

const STOP = new Set(
  "a an and are as at be but by for from has have in into is it its of on or so that the their then there these this to was were will with when which while should would could must can add make makes made new use uses using fix bug feature change update support function method return returns value values file files code test tests please also only just each every like not does dont don't".split(" "),
);

const TEXT_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".json", ".toml", ".yaml", ".yml", ".md", ".txt", ".cfg", ".ini", ".html", ".css", ".scss", ".vue", ".svelte", ".sql", ".sh", ".swift", ".c", ".h", ".cpp", ".hpp"]);

export function extractKeywords(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/`([^`]+)`/g)) for (const part of m[1]!.split(/[^\w.-]+/)) if (part.length >= 2) found.add(part.toLowerCase());
  for (const m of text.matchAll(/[A-Za-z_][\w.-]*/g)) {
    const w = m[0].replace(/[.-]+$/, "");
    if (w.length >= 3 && !STOP.has(w.toLowerCase())) found.add(w.toLowerCase());
    // split camelCase / snake_case identifiers into parts too
    for (const part of w.split(/(?=[A-Z])|[_.-]/)) if (part.length >= 4 && !STOP.has(part.toLowerCase())) found.add(part.toLowerCase());
  }
  return [...found];
}

export interface ContextFile {
  path: string;
  content: string;
  score: number;
}

export interface ContextPack {
  files: ContextFile[];
  omitted: string[];
  chars: number;
}

/** Choose the files most relevant to `query`, include them whole while they fit in `budgetChars`. */
export function selectContext(ws: string, profile: RepoProfile, query: string, budgetChars: number): ContextPack {
  const keywords = extractKeywords(query);
  const scored: { path: string; score: number }[] = [];
  for (const path of profile.files) {
    if (!TEXT_EXT.has(extname(path).toLowerCase())) continue;
    const size = fileSize(ws, path);
    if (size <= 0 || size > 100_000) continue;
    const lowerPath = path.toLowerCase();
    const stem = basename(lowerPath, extname(lowerPath));
    let score = 0;
    for (const k of keywords) {
      if (stem === k) score += 6;
      else if (lowerPath.includes(k)) score += 3;
    }
    let content = "";
    try {
      content = readFileSync(join(ws, path), "utf8").toLowerCase();
    } catch {
      continue;
    }
    for (const k of keywords) if (content.includes(k)) score += 1;
    if (score > 0) scored.push({ path, score: isTestFile(path) ? score * 0.8 : score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  const files: ContextFile[] = [];
  const omitted: string[] = [];
  let chars = 0;
  for (const { path, score } of scored.slice(0, 25)) {
    const content = readFileSync(join(ws, path), "utf8");
    if (chars + content.length > budgetChars) {
      omitted.push(path);
      continue;
    }
    files.push({ path, content, score });
    chars += content.length;
  }
  return { files, omitted, chars };
}

export function renderContext(pack: ContextPack): string {
  if (pack.files.length === 0) return "(No files matched the task keywords. Use find/grep/read to locate the relevant code.)";
  const blocks = pack.files.map((f) => `### ${f.path}\n\`\`\`\n${f.content.replace(/\n$/, "")}\n\`\`\``);
  const more = pack.omitted.length ? `\n\nAlso possibly relevant (not shown, read them if needed): ${pack.omitted.join(", ")}` : "";
  return blocks.join("\n\n") + more;
}
