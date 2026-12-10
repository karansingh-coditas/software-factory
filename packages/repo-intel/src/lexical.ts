/**
 * BM25 full-text retrieval over code tokens. Identifiers are split into sub-words (couponDiscount →
 * coupon, discount; VIP_DISCOUNT_RATE → vip, discount, rate) and lightly stemmed (expired/expires →
 * expir), so plain-language task text can match code vocabulary. Rare words outweigh common ones.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const STOP = new Set(
  "the a an and or but if then else for while of to in on at by from with into as is are was were be been it its this that these those not no do does did can could should would will must may might have has had which who when where what how all any each every some other such only also just than too very new use used using return returns value values const let var function class import export default true false null undefined self none".split(" "),
);

/** Light suffix stripping: good enough to join expired/expires/expiry and coupon/coupons. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 3) return w;
  // Longest suffixes first; joins notify/notifier/notification, pay/paying, expire/expired/expiry.
  for (const [suf, rep] of [["ications", ""], ["ication", ""], ["ations", ""], ["ation", ""], ["ifiers", "if"], ["ifier", "if"], ["ifies", "if"], ["ified", "if"], ["ify", "if"], ["iers", ""], ["ier", ""], ["ying", ""], ["ies", "y"], ["ied", "y"], ["ing", ""], ["ed", ""], ["es", ""], ["s", ""], ["ly", ""], ["y", ""], ["e", ""]] as const) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) {
      w = w.slice(0, -suf.length) + rep;
      // getting → gett → get; shipped → shipp → ship (only after stripping, so "ball"/"class" stay)
      if (/([bdfgklmnprt])\1$/.test(w)) w = w.slice(0, -1);
      break;
    }
  }
  return w;
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []) {
    // Split camelCase / PascalCase / ACRONYMWords, then stem.
    for (const part of raw.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
      const p = part.toLowerCase();
      if (p.length < 3 || STOP.has(p)) continue;
      out.push(stem(p));
    }
  }
  return out;
}

export interface LexicalIndex {
  docs: Map<string, Map<string, number>>;
  lengths: Map<string, number>;
  df: Map<string, number>;
  avgLen: number;
}

export function buildLexicalIndex(ws: string, files: readonly string[], maxBytes = 200_000): LexicalIndex {
  const docs = new Map<string, Map<string, number>>();
  const lengths = new Map<string, number>();
  const df = new Map<string, number>();
  for (const path of files) {
    let text: string;
    try {
      text = readFileSync(join(ws, path), "utf8");
    } catch {
      continue;
    }
    if (text.length > maxBytes || text.includes("\0")) continue;
    // The path is part of the document, weighted by repetition.
    const tokens = [...tokenize(text), ...tokenize(path.replace(/[/._-]+/g, " ")), ...tokenize(path.replace(/[/._-]+/g, " "))];
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    docs.set(path, tf);
    lengths.set(path, tokens.length);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const total = [...lengths.values()].reduce((a, b) => a + b, 0);
  return { docs, lengths, df, avgLen: docs.size ? total / docs.size : 1 };
}

export function bm25(index: LexicalIndex, query: string, k1 = 1.2, b = 0.75): Map<string, number> {
  const qTokens = [...new Set(tokenize(query))];
  const n = index.docs.size;
  const scores = new Map<string, number>();
  for (const [path, tf] of index.docs) {
    const len = index.lengths.get(path) ?? 0;
    let s = 0;
    for (const q of qTokens) {
      const f = tf.get(q);
      if (!f) continue;
      const df = index.df.get(q) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / index.avgLen)));
    }
    if (s > 0) scores.set(path, s);
  }
  return scores;
}
