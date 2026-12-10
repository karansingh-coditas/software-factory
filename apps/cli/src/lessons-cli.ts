/** `factory lessons …`: see and prune what the factory learned about each repository (P7). */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { FactoryConfig } from "@factory/config";
import { LessonStore, listKnowledge, type Lesson } from "@factory/orchestrator";

const line = (l: Lesson) =>
  `  ${l.id}  ${l.confidence.padEnd(6)} ${l.source.padEnd(8)} used ${String(l.timesUsed).padStart(2)}x  ${l.text}${l.triggers.length ? `   [${l.triggers.join(", ")}]` : ""}`;

export function cmdLessons(config: FactoryConfig, args: string[], repo: string | undefined): number {
  const [sub, id] = args;
  if (sub === "forget") {
    if (!id) throw new Error("usage: factory lessons forget <lesson-id> [--repo <url|path>]");
    const stores = repo ? [storeFor(config, repo)] : listKnowledge(config.homeDir).map((k) => storeFor(config, k.project === "(all projects, by stack)" ? "/" : k.project));
    const ok = stores.some((s) => s.forget(id));
    console.log(ok ? `Forgot ${id}.` : `No lesson ${id}.`);
    return ok ? 0 : 3;
  }
  if (sub && sub !== "list") throw new Error("usage: factory lessons [list] [--repo <url|path>] | factory lessons forget <lesson-id>");
  if (repo) {
    const s = storeFor(config, repo);
    const all = s.all();
    console.log(`${s.label}: ${all.length} lesson(s)`);
    for (const l of all) console.log(line(l));
    return 0;
  }
  const known = listKnowledge(config.homeDir);
  if (!known.length) console.log("No lessons yet. They are recorded after runs (measured facts) and after runs that needed fixes (Curator).");
  for (const k of known) {
    console.log(`\n${k.project}  (${k.lessons.length})`);
    for (const l of k.lessons) console.log(line(l));
  }
  return 0;
}

function storeFor(config: FactoryConfig, repo: string): LessonStore {
  return new LessonStore(config.homeDir, existsSync(repo) ? resolve(repo) : repo);
}
