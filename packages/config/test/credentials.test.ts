import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialError, CredentialStore, credentialsPath } from "@factory/config";
import { authConfigArgs, git } from "@factory/git";

const KEY = "unit-test-secret-key-0123456789";
const TOKEN = "ghp_unitTestToken0123456789abcdefghijkl";

describe("encrypted credential store", () => {
  it("round-trips a token without ever storing it in clear text", () => {
    const home = mkdtempSync(join(tmpdir(), "sf-cred-"));
    const store = new CredentialStore(home, KEY);
    store.add("https://github.com/my-org/", "x-access-token", TOKEN);
    expect(readFileSync(credentialsPath(home), "utf8")).not.toContain(TOKEN);
    expect(store.find("https://github.com/my-org/repo.git")).toEqual({ prefix: "https://github.com/my-org/", username: "x-access-token", token: TOKEN });
    expect(store.list()).toEqual([expect.objectContaining({ prefix: "https://github.com/my-org/", username: "x-access-token" })]);
    expect(JSON.stringify(store.list())).not.toContain(TOKEN);
  });

  it("picks the longest matching prefix and only on path boundaries", () => {
    const store = new CredentialStore(mkdtempSync(join(tmpdir(), "sf-cred-")), KEY);
    store.add("https://github.com/", "u-host", "t-host");
    store.add("https://github.com/my-org", "u-org", "t-org");
    expect(store.find("https://github.com/my-org/repo")?.token).toBe("t-org");
    expect(store.find("https://github.com/my-org-evil/repo")?.token).toBe("t-host");
    expect(store.find("https://gitlab.com/my-org/repo")).toBeUndefined();
    expect(store.find("git@github.com:my-org/repo.git")).toBeUndefined();
    expect(store.find("C:\\code\\repo")).toBeUndefined();
  });

  it("fails closed with a wrong key or a tampered entry", () => {
    const home = mkdtempSync(join(tmpdir(), "sf-cred-"));
    new CredentialStore(home, KEY).add("https://github.com/a/", "u", TOKEN);
    expect(() => new CredentialStore(home, "another-secret-key-0123456789").find("https://github.com/a/r")).toThrow(CredentialError);
    // Moving an entry to another host breaks its authentication tag (prefix is associated data).
    const file = credentialsPath(home);
    writeFileSync(file, readFileSync(file, "utf8").replace("https://github.com/a", "https://evil.example/a"));
    expect(() => new CredentialStore(home, KEY).find("https://evil.example/a/r")).toThrow(/tampered/);
  });

  it("requires a secret key and rejects URLs with embedded credentials", () => {
    const home = mkdtempSync(join(tmpdir(), "sf-cred-"));
    expect(() => new CredentialStore(home, undefined)).toThrow(/FACTORY_SECRET_KEY/);
    expect(() => new CredentialStore(home, KEY).add("https://user:pw@github.com/a/", "u", TOKEN)).toThrow(/credentials in the URL/);
  });
});

describe("git auth via environment-only credential helper", () => {
  it("answers git's credential request from the child env, ignoring any host helper", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-gitauth-"));
    const fill = await new Promise<string>((resolve, reject) => {
      const { execFile } = require("node:child_process") as typeof import("node:child_process");
      const child = execFile(
        "git",
        [...authConfigArgs(), "credential", "fill"],
        { cwd: dir, env: { ...process.env, FACTORY_GIT_USERNAME: "x-access-token", FACTORY_GIT_TOKEN: TOKEN, GIT_TERMINAL_PROMPT: "0" } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
      child.stdin!.end("protocol=https\nhost=github.com\npath=my-org/repo.git\n\n");
    });
    expect(fill).toContain("username=x-access-token");
    expect(fill).toContain(`password=${TOKEN}`);
    // The helper text itself carries no secret (it is visible in process listings).
    expect(authConfigArgs().join(" ")).not.toContain(TOKEN);
  });

  it("refuses clone URLs with embedded credentials and redacts the token from git errors", async () => {
    const { cloneRepo } = await import("@factory/git");
    await expect(cloneRepo("https://user:secret@example.invalid/r.git", join(tmpdir(), "never"))).rejects.toThrow(/credentials in the repository URL/);
    const dir = mkdtempSync(join(tmpdir(), "sf-gitauth-"));
    const err = await git(dir, ["ls-remote", `https://${TOKEN}@example.invalid/x.git`], { auth: { username: "u", token: TOKEN } }).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain(TOKEN);
  });
});
