/**
 * Giving a cloned repository its .env (a clone never has one: .env files are not committed).
 *
 * - The .env saved for this repository (`factory env set`, or the start-a-run form) is written to the
 *   workspace root; its values are redacted everywhere from then on.
 * - Without one, a committed .env.example (or .env.sample / .env.template) is copied to .env, so the
 *   repository's own defaults load.
 * The file is listed in .git/info/exclude, so it never enters a snapshot, diff, commit or push, and the
 * agents' path policy refuses to read it (its values reach only install/build/test scripts).
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRepoEnv, RepoEnvStore, type FactoryConfig } from "@factory/config";
import { addKnownSecrets, type FactoryPiRuntime } from "@factory/pi-runtime";
import type { RunEvent } from "./types.ts";

export const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template"];

export type RepoEnvOutcome =
  | { kind: "saved"; names: string[] }
  | { kind: "example"; from: string }
  | { kind: "committed" }
  | { kind: "none" };

/** Keep the workspace's .env out of git, whatever the repository's .gitignore says. */
function excludeFromGit(ws: string): void {
  const file = join(ws, ".git", "info", "exclude");
  mkdirSync(join(ws, ".git", "info"), { recursive: true });
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!/^\/\.env$/m.test(current)) appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}# factory: the repository's .env (provided by the factory, never committed)\n/.env\n`);
}

export function provideRepoEnv(args: {
  ws: string;
  source: string;
  config: Pick<FactoryConfig, "homeDir" | "secretKey">;
  rt: Pick<FactoryPiRuntime, "knownSecrets">;
  emit: (e: RunEvent) => void;
}): RepoEnvOutcome {
  const { ws, emit } = args;
  const target = join(ws, ".env");
  // A committed .env is the repository's own business: never overwritten or excluded.
  if (existsSync(target)) return { kind: "committed" };

  let saved: string | undefined;
  if (args.config.secretKey) {
    try {
      saved = new RepoEnvStore(args.config.homeDir, args.config.secretKey).get(args.source);
    } catch (e) {
      emit({ type: "warn", message: `the saved .env for this repository could not be used: ${(e as Error).message}` });
    }
  }
  if (saved !== undefined) {
    const vars = parseRepoEnv(saved);
    addKnownSecrets(args.rt, Object.values(vars));
    excludeFromGit(ws);
    writeFileSync(target, saved, { mode: 0o600 });
    const names = Object.keys(vars);
    emit({ type: "info", message: `.env: ${names.length} variable(s) from the .env saved for this repository (values hidden from agents and logs)` });
    return { kind: "saved", names };
  }
  const example = ENV_EXAMPLES.find((f) => existsSync(join(ws, f)));
  if (example) {
    excludeFromGit(ws);
    copyFileSync(join(ws, example), target);
    emit({ type: "info", message: `.env: no .env saved for this repository, so ${example} was copied to .env (save the real one with \`factory env set\` or on the start-a-run page)` });
    return { kind: "example", from: example };
  }
  return { kind: "none" };
}
