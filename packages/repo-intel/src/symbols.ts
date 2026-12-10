/**
 * Symbol index (BLUEPRINT §6.1): tree-sitter definitions, imports and references per file.
 * Deterministic and cached by content hash, so unchanged files are never re-parsed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";

const require = createRequire(import.meta.url);
// The VS Code bundle ships web-tree-sitter and matching grammars together (ABI-compatible by construction).
const TS = require("@vscode/tree-sitter-wasm") as typeof import("@vscode/tree-sitter-wasm");
const WASM_DIR = join(dirname(require.resolve("@vscode/tree-sitter-wasm")), "/");

/** Bump when extraction logic changes, to invalidate cached entries. */
const INDEX_VERSION = 4;

export type Lang = "javascript" | "typescript" | "tsx" | "python" | "go" | "rust" | "java" | "csharp";
export type DefKind = "function" | "class" | "method" | "interface" | "type" | "enum" | "variable";

export interface SymbolDef {
  name: string;
  kind: DefKind;
  line: number;
  endLine: number;
  /** First line of the definition, trimmed. */
  signature: string;
  exported: boolean;
  /** Enclosing class for methods. */
  container?: string;
}

export interface FileSymbols {
  path: string;
  lang: Lang;
  lines: number;
  defs: SymbolDef[];
  /** Raw import specifiers as written ("./util.js", "os.path", "github.com/x/y"). */
  imports: string[];
  /** Distinct identifiers referenced in the file (excluding its own definitions' names). */
  refs: string[];
}

const LANG_BY_EXT: Record<string, Lang> = {
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".cs": "csharp",
};

export const langOf = (path: string): Lang | undefined => LANG_BY_EXT[extname(path).toLowerCase()];

const JS_DEFS = `
(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function
(method_definition name: (property_identifier) @name) @def.method
(pair key: (property_identifier) @name value: [(arrow_function) (function_expression)]) @def.method
(variable_declarator name: (identifier) @name) @def.variable
`;
const JS_IMPORTS = `
(import_statement source: (string) @source)
(export_statement source: (string) @source)
(call_expression function: (identifier) @fn arguments: (arguments . (string) @source) (#eq? @fn "require"))
(call_expression function: (import) arguments: (arguments . (string) @source))
`;

const QUERIES: Record<Lang, { defs: string; imports: string; refs: string }> = {
  javascript: {
    defs: `${JS_DEFS}(class_declaration name: (identifier) @name) @def.class`,
    imports: JS_IMPORTS,
    refs: "(identifier) @ref (property_identifier) @ref",
  },
  typescript: {
    defs: `${JS_DEFS}
(class_declaration name: (type_identifier) @name) @def.class
(abstract_class_declaration name: (type_identifier) @name) @def.class
(interface_declaration name: (type_identifier) @name) @def.interface
(type_alias_declaration name: (type_identifier) @name) @def.type
(enum_declaration name: (identifier) @name) @def.enum
(method_signature name: (property_identifier) @name) @def.method`,
    imports: JS_IMPORTS,
    refs: "(identifier) @ref (property_identifier) @ref (type_identifier) @ref",
  },
  tsx: { defs: "", imports: "", refs: "" }, // filled below (same as typescript)
  python: {
    defs: `
(function_definition name: (identifier) @name) @def.function
(class_definition name: (identifier) @name) @def.class
(module (expression_statement (assignment left: (identifier) @name) @def.variable))`,
    imports: `
(import_statement name: (dotted_name) @source)
(import_statement name: (aliased_import name: (dotted_name) @source))
(import_from_statement module_name: (dotted_name) @source)
(import_from_statement module_name: (relative_import) @source)`,
    refs: "(identifier) @ref",
  },
  go: {
    defs: `
(function_declaration name: (identifier) @name) @def.function
(method_declaration name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name) @def.type`,
    imports: "(import_spec path: (interpreted_string_literal) @source)",
    refs: "(identifier) @ref (field_identifier) @ref (type_identifier) @ref",
  },
  rust: {
    defs: `
(function_item name: (identifier) @name) @def.function
(struct_item name: (type_identifier) @name) @def.class
(enum_item name: (type_identifier) @name) @def.enum
(trait_item name: (type_identifier) @name) @def.interface
(type_item name: (type_identifier) @name) @def.type`,
    imports: "(use_declaration argument: (_) @source)",
    refs: "(identifier) @ref (field_identifier) @ref (type_identifier) @ref",
  },
  java: {
    defs: `
(class_declaration name: (identifier) @name) @def.class
(interface_declaration name: (identifier) @name) @def.interface
(enum_declaration name: (identifier) @name) @def.enum
(record_declaration name: (identifier) @name) @def.class
(method_declaration name: (identifier) @name) @def.method
(constructor_declaration name: (identifier) @name) @def.method`,
    imports: "(import_declaration (scoped_identifier) @source)",
    refs: "(identifier) @ref (type_identifier) @ref",
  },
  csharp: {
    defs: `
(class_declaration name: (identifier) @name) @def.class
(struct_declaration name: (identifier) @name) @def.class
(record_declaration name: (identifier) @name) @def.class
(interface_declaration name: (identifier) @name) @def.interface
(enum_declaration name: (identifier) @name) @def.enum
(method_declaration name: (identifier) @name) @def.method
(constructor_declaration name: (identifier) @name) @def.method
(property_declaration name: (identifier) @name) @def.variable`,
    imports: "(using_directive (qualified_name) @source) (using_directive (identifier) @source)",
    refs: "(identifier) @ref",
  },
};
QUERIES.tsx = QUERIES.typescript;

/** Node types that open a function scope: definitions inside them are locals, not API. */
const FUNCTION_SCOPES = new Set([
  "function_declaration", "generator_function_declaration", "function_expression", "arrow_function", "method_definition",
  "function_definition", "function_item", "method_declaration", "constructor_declaration", "func_literal", "lambda", "closure_expression",
]);
const CLASS_SCOPES = new Set(["class_declaration", "abstract_class_declaration", "class_definition", "class_body", "interface_declaration", "impl_item", "trait_item"]);

const NOISE_REFS = new Set(
  "this self super true false null undefined none None True False console require module exports import export default return new let const var function class if else for while async await of in is not and or len str int float dict list print".split(" "),
);

type TSNode = import("@vscode/tree-sitter-wasm").Node;

interface LoadedLang {
  language: import("@vscode/tree-sitter-wasm").Language;
  defs: import("@vscode/tree-sitter-wasm").Query;
  imports: import("@vscode/tree-sitter-wasm").Query;
  refs: import("@vscode/tree-sitter-wasm").Query;
}

let initPromise: Promise<void> | undefined;
const loaded = new Map<Lang, Promise<LoadedLang>>();

function wasmFile(lang: Lang) {
  return join(WASM_DIR, `tree-sitter-${lang === "csharp" ? "c-sharp" : lang}.wasm`);
}

async function loadLang(lang: Lang): Promise<LoadedLang> {
  initPromise ??= TS.Parser.init({ locateFile: (f: string) => join(WASM_DIR, f) });
  await initPromise;
  let p = loaded.get(lang);
  if (!p) {
    p = (async () => {
      const language = await TS.Language.load(wasmFile(lang));
      const q = QUERIES[lang];
      return { language, defs: new TS.Query(language, q.defs), imports: new TS.Query(language, q.imports), refs: new TS.Query(language, q.refs) };
    })();
    loaded.set(lang, p);
  }
  return p;
}

interface Enclosing {
  inFunction: boolean;
  functionDepth: number;
  /** Name of the outermost enclosing function (for factory functions returning objects). */
  outerFunction?: string;
  /** The definition sits in an object literal (before any function boundary). */
  inObjectLiteral: boolean;
  className?: string;
  exported: boolean;
}

function functionName(n: TSNode): string | undefined {
  const own = n.childForFieldName("name");
  if (own) return own.text;
  if (n.parent?.type === "variable_declarator") return n.parent.childForFieldName("name")?.text;
  return undefined;
}

function enclosing(node: TSNode): Enclosing {
  let functionDepth = 0;
  let outerFunction: string | undefined;
  let className: string | undefined;
  let exported = false;
  let inObjectLiteral = false;
  let crossedFunction = false;
  for (let n = node.parent; n; n = n.parent) {
    if (!crossedFunction && n.type === "object") inObjectLiteral = true;
    if (FUNCTION_SCOPES.has(n.type)) {
      functionDepth++;
      crossedFunction = true;
      outerFunction = functionName(n) ?? outerFunction;
    }
    if (!className && CLASS_SCOPES.has(n.type)) {
      const nameNode = n.childForFieldName("name") ?? n.parent?.childForFieldName("name") ?? n.childForFieldName("type");
      if (nameNode) className = nameNode.text;
    }
    if (n.type === "export_statement") exported = true;
  }
  return { inFunction: functionDepth > 0, functionDepth, ...(outerFunction ? { outerFunction } : {}), inObjectLiteral, ...(className ? { className } : {}), exported };
}

function stripQuotes(s: string): string {
  return s.replace(/^[`'"]|[`'"]$/g, "");
}

export function extractSymbols(path: string, source: string, lang: Lang, L: LoadedLang): FileSymbols {
  const parser = new TS.Parser();
  parser.setLanguage(L.language);
  const tree = parser.parse(source);
  if (!tree) return { path, lang, lines: source.split("\n").length, defs: [], imports: [], refs: [] };
  const root = tree.rootNode;
  const lines = source.split("\n");

  const defs: SymbolDef[] = [];
  for (const m of L.defs.matches(root)) {
    const nameCap = m.captures.find((c) => c.name === "name");
    const defCap = m.captures.find((c) => c.name.startsWith("def."));
    if (!nameCap || !defCap) continue;
    let kind = defCap.name.slice(4) as DefKind;
    const node = defCap.node;
    const ctx = enclosing(node);
    // Factory pattern: `export function createX() { return { method() {...}, other: () => ... } }`.
    // Methods of an object literal inside a single top-level function are that module's real API.
    const factoryMethod = kind === "method" && ctx.inObjectLiteral && ctx.functionDepth === 1 && !ctx.className;
    if (ctx.inFunction && !factoryMethod) continue; // locals (and classes declared inside functions) are not API
    if (kind === "variable") {
      // JS/TS: keep top-level declarations only; arrow/function values are functions.
      const value = node.childForFieldName("value");
      if (value && ["arrow_function", "function_expression", "function"].includes(value.type)) kind = "function";
      if (ctx.className) continue;
    }
    if (lang === "python" && kind === "function" && ctx.className) kind = "method";
    if (lang === "go" || lang === "rust" || lang === "java" || lang === "csharp") ctx.exported = /^[A-Z]/.test(nameCap.node.text) || /\bpub\b|\bpublic\b/.test(node.text.slice(0, 80));
    if (lang === "python") ctx.exported = !nameCap.node.text.startsWith("_");
    const startRow = node.startPosition.row;
    defs.push({
      name: nameCap.node.text,
      kind,
      line: startRow + 1,
      endLine: node.endPosition.row + 1,
      signature: (lines[startRow] ?? "").trim().slice(0, 140),
      exported: ctx.exported,
      ...(kind === "method" && (ctx.className ?? (factoryMethod ? ctx.outerFunction : undefined))
        ? { container: (ctx.className ?? ctx.outerFunction)! }
        : {}),
    });
  }

  const imports = [...new Set(L.imports.captures(root).filter((c) => c.name === "source").map((c) => stripQuotes(c.node.text)))];
  const own = new Set(defs.map((d) => d.name));
  const refs = [...new Set(L.refs.captures(root).map((c) => c.node.text))].filter((r) => r.length >= 3 && !NOISE_REFS.has(r) && !own.has(r)).sort();

  tree.delete();
  parser.delete();
  return { path, lang, lines: lines.length, defs, imports, refs };
}

export interface SymbolIndex {
  files: Map<string, FileSymbols>;
  /** symbol name → files defining it */
  definers: Map<string, string[]>;
  stats: { parsed: number; cached: number; skipped: number };
}

export interface IndexOptions {
  /** Directory for the content-hash cache; no caching when omitted. */
  cacheDir?: string;
  /** Files larger than this are skipped (generated/minified code). */
  maxBytes?: number;
}

export async function buildSymbolIndex(ws: string, files: readonly string[], opts: IndexOptions = {}): Promise<SymbolIndex> {
  const result: SymbolIndex = { files: new Map(), definers: new Map(), stats: { parsed: 0, cached: 0, skipped: 0 } };
  if (opts.cacheDir) mkdirSync(opts.cacheDir, { recursive: true });
  for (const path of files) {
    const lang = langOf(path);
    if (!lang) continue;
    let source: string;
    try {
      source = readFileSync(join(ws, path), "utf8");
    } catch {
      result.stats.skipped++;
      continue;
    }
    if (source.length > (opts.maxBytes ?? 300_000) || source.includes("\0")) {
      result.stats.skipped++;
      continue;
    }
    const hash = createHash("sha1").update(`${INDEX_VERSION}\0${lang}\0`).update(source).digest("hex");
    const cachePath = opts.cacheDir ? join(opts.cacheDir, `${hash}.json`) : undefined;
    let fs: FileSymbols | undefined;
    if (cachePath && existsSync(cachePath)) {
      try {
        fs = { ...(JSON.parse(readFileSync(cachePath, "utf8")) as FileSymbols), path };
        result.stats.cached++;
      } catch {
        fs = undefined;
      }
    }
    if (!fs) {
      fs = extractSymbols(path, source, lang, await loadLang(lang));
      result.stats.parsed++;
      if (cachePath) writeFileSync(cachePath, JSON.stringify(fs));
    }
    result.files.set(path, fs);
    for (const d of fs.defs) {
      const list = result.definers.get(d.name) ?? [];
      if (!list.includes(path)) list.push(path);
      result.definers.set(d.name, list);
    }
  }
  return result;
}
