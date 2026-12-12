import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RepoEnvError, RepoEnvStore, repoKey } from "@factory/config";
import { git } from "@factory/git";
import { checkToolCall, isSecretEnvFile } from "@factory/pi-runtime";
import { provideRepoEnv } from "../src/repoenv.ts";
import type { RunEvent } from "../src/types.ts";

const SECRET_KEY = "0123456789abcdef0123456789abcdef";
const ENV = "# app settings\nDATABASE_URL=postgres://app:s3cretPassw0rd@db:5432/app\nPORT=3000\n";

describe("repository .env store", () => {
  it("treats ssh, https and .git forms of a repository as one", () => {
    const k = repoKey("https://GitHub.com/acme/shop.git");
    expect(k).toBe("https://github.com/acme/shop");
    expect(repoKey("git@github.com:acme/shop.git")).toBe(k);
    expect(repoKey("ssh://git@github.com/acme/shop")).toBe(k);
    expect(repoKey("https://github.com/acme/shop/")).toBe(k);
    expect(repoKey("https://github.com/acme/shop-api")).not.toBe(k);
  });

  it("saves encrypted, shows names only, and refuses a changed key or tampering", () => {
    const home = mkdtempSync(join(tmpdir(), "sf-env-"));
    const store = new RepoEnvStore(home, SECRET_KEY);
    expect(store.set("git@github.com:acme/shop.git", ENV)).toMatchObject({ key: "https://github.com/acme/shop", names: ["DATABASE_URL", "PORT"] });
    expect(readFileSync(join(home, "repo-env.json"), "utf8")).not.toContain("s3cretPassw0rd");
    expect(store.get("https://github.com/acme/shop")).toBe(ENV);
    expect(store.info("https://github.com/acme/shop.git")?.names).toEqual(["DATABASE_URL", "PORT"]);
    expect(store.get("https://github.com/acme/other")).toBeUndefined();

    expect(() => new RepoEnvStore(home, "another-key-0123456789abcdef").get("https://github.com/acme/shop")).toThrow(/Cannot decrypt/);
    const file = JSON.parse(readFileSync(join(home, "repo-env.json"), "utf8"));
    file.entries[0].key = "https://github.com/evil/repo"; // moving an entry to another repository breaks authentication
    writeFileSync(join(home, "repo-env.json"), JSON.stringify(file));
    expect(() => store.get("https://github.com/evil/repo")).toThrow(/Cannot decrypt/);

    expect(() => store.set("https://github.com/acme/shop", "just some text")).toThrow(RepoEnvError);
    expect(() => new RepoEnvStore(home, undefined)).toThrow(/FACTORY_SECRET_KEY/);
    expect(store.remove("https://github.com/evil/repo")).toBe(true);
    expect(store.list()).toEqual([]);
  });
});

describe("agents and .env files", () => {
  it("never read or change a real .env, at any depth or case; templates stay readable", () => {
    const ws = mkdtempSync(join(tmpdir(), "sf-pol-"));
    const policy = { workspaceDir: ws, allowedTools: ["read", "grep", "edit", "ls"], protectedWritePaths: [], writeExceptions: [] };
    for (const path of [".env", ".env.local", "api/.ENV", "web/.env.production"]) {
      expect(isSecretEnvFile(path.replace(/\\/g, "/"))).toBe(true);
      expect(checkToolCall(policy, "read", { path }).allow).toBe(false);
      expect(checkToolCall(policy, "grep", { path, pattern: "KEY" }).allow).toBe(false);
    }
    for (const path of [".env.example", "api/.env.sample", ".env.template", "src/env.ts", ".envrc.md"]) {
      expect(checkToolCall(policy, "read", { path }).allow).toBe(true);
    }
  });
});

describe("provideRepoEnv", () => {
  async function workspace(files: Record<string, string> = {}) {
    const ws = mkdtempSync(join(tmpdir(), "sf-ws-"));
    await git(ws, ["init", "-q", "-b", "main"]);
    for (const [f, c] of Object.entries(files)) writeFileSync(join(ws, f), c);
    writeFileSync(join(ws, "README.md"), "x\n");
    await git(ws, ["add", "-A"]);
    await git(ws, ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "init"]);
    return ws;
  }
  const run = (ws: string, home: string, secretKey?: string) => {
    const events: RunEvent[] = [];
    const rt = { knownSecrets: [] as string[] };
    const outcome = provideRepoEnv({ ws, source: "https://github.com/acme/shop", config: { homeDir: home, ...(secretKey ? { secretKey } : {}) }, rt, emit: (e) => events.push(e) });
    return { outcome, events, rt };
  };

  it("writes the saved .env, keeps it out of git, and redacts its values", async () => {
    const home = mkdtempSync(join(tmpdir(), "sf-home-"));
    new RepoEnvStore(home, SECRET_KEY).set("git@github.com:acme/shop.git", ENV);
    const ws = await workspace({ ".env.example": "DATABASE_URL=\n" });
    const { outcome, events, rt } = run(ws, home, SECRET_KEY);
    expect(outcome).toEqual({ kind: "saved", names: ["DATABASE_URL", "PORT"] });
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe(ENV);
    expect((await git(ws, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe(""); // never staged, diffed or committed
    expect(rt.knownSecrets).toContain("postgres://app:s3cretPassw0rd@db:5432/app");
    expect(rt.knownSecrets).not.toContain("3000"); // too short to be worth redacting
    expect(JSON.stringify(events)).not.toContain("s3cretPassw0rd");
  });

  it("falls back to a committed .env.example, and never touches a committed .env", async () => {
    const home = mkdtempSync(join(tmpdir(), "sf-home-"));
    const ws = await workspace({ ".env.example": "PORT=3000\n" });
    expect(run(ws, home, SECRET_KEY).outcome).toEqual({ kind: "example", from: ".env.example" });
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe("PORT=3000\n");
    expect((await git(ws, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");

    const committed = await workspace({ ".env": "OWN=1\n" });
    new RepoEnvStore(home, SECRET_KEY).set("https://github.com/acme/shop", ENV);
    expect(run(committed, home, SECRET_KEY).outcome).toEqual({ kind: "committed" });
    expect(readFileSync(join(committed, ".env"), "utf8")).toBe("OWN=1\n");

    const bare = await workspace();
    expect(run(bare, home).outcome).toEqual({ kind: "none" }); // no FACTORY_SECRET_KEY, no example
  });
});
