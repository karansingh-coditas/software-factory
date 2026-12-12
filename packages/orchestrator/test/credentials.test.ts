import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialStore } from "@factory/config";
import { assertNoUrlCredentials, isSshUrl, sshCommand } from "@factory/git";
import { credentialFor, tokenFor } from "../src/credentials.ts";

const git = { token: "ghp_env", username: "x-access-token", tokenHosts: ["github.com"], sshKey: "/keys/id_ed25519" };

describe("credentialFor", () => {
  it("uses the .env SSH key for ssh remotes, with the factory's own known_hosts by default", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "sf-cred-"));
    for (const url of ["git@github.com:acme/shop.git", "ssh://git@github.com/acme/shop.git"]) {
      expect(credentialFor({ homeDir, git }, url)).toEqual({ ssh: { keyPath: "/keys/id_ed25519", knownHostsFile: join(homeDir, "ssh", "known_hosts"), strict: false } });
    }
    expect(credentialFor({ homeDir, git: { ...git, sshKnownHosts: "/etc/kh" } }, "git@github.com:a/b")).toEqual({ ssh: { keyPath: "/keys/id_ed25519", knownHostsFile: "/etc/kh", strict: true } });
    expect(credentialFor({ homeDir, git: { ...git, sshKey: undefined } }, "git@github.com:a/b")).toBeUndefined();
  });

  it("sends the .env token only to its hosts", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "sf-cred-"));
    expect(credentialFor({ homeDir, git }, "https://github.com/acme/shop.git")).toEqual({ username: "x-access-token", token: "ghp_env" });
    expect(credentialFor({ homeDir, git }, "https://GitHub.com/acme/shop")).toEqual({ username: "x-access-token", token: "ghp_env" });
    expect(credentialFor({ homeDir, git }, "https://gitlab.com/acme/shop.git")).toBeUndefined();
    expect(credentialFor({ homeDir, git }, "https://github.com.evil.io/acme/shop.git")).toBeUndefined();
    expect(credentialFor({ homeDir, git }, "C:\\code\\shop")).toBeUndefined();
    expect(credentialFor({ homeDir }, "https://github.com/acme/shop.git")).toBeUndefined();
    expect(tokenFor({ homeDir, git }, "git@github.com:acme/shop.git")).toBeUndefined();
  });

  it("prefers a stored token for a matching prefix over the .env token", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "sf-cred-"));
    const secretKey = "0123456789abcdef0123456789abcdef";
    new CredentialStore(homeDir, secretKey).add("https://github.com/acme/", "bot", "ghp_stored");
    expect(credentialFor({ homeDir, secretKey, git }, "https://github.com/acme/shop.git")).toEqual({ username: "bot", token: "ghp_stored" });
    expect(credentialFor({ homeDir, secretKey, git }, "https://github.com/other/app.git")).toEqual({ username: "x-access-token", token: "ghp_env" });
  });
});

describe("ssh helpers", () => {
  it("recognises ssh remotes", () => {
    expect(isSshUrl("git@github.com:acme/shop.git")).toBe(true);
    expect(isSshUrl("ssh://git@github.com:2222/acme/shop.git")).toBe(true);
    expect(isSshUrl("https://github.com/acme/shop.git")).toBe(false);
    expect(isSshUrl("C:\\code\\shop")).toBe(false);
  });

  it("builds a non-interactive ssh command that uses only the given key", () => {
    const cmd = sshCommand({ keyPath: "C:\\Users\\me\\.ssh\\id_ed25519", knownHostsFile: "/f/known_hosts", strict: false });
    expect(cmd).toBe('ssh -i "C:/Users/me/.ssh/id_ed25519" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o UserKnownHostsFile="/f/known_hosts" -o StrictHostKeyChecking=accept-new');
    expect(sshCommand({ keyPath: "/k", knownHostsFile: "/kh", strict: true })).toContain("StrictHostKeyChecking=yes");
  });

  it("allows an ssh user name in the URL but never a secret", () => {
    expect(() => assertNoUrlCredentials("ssh://git@github.com/acme/shop.git")).not.toThrow();
    expect(() => assertNoUrlCredentials("git@github.com:acme/shop.git")).not.toThrow();
    expect(() => assertNoUrlCredentials("https://x:ghp_123@github.com/acme/shop.git")).toThrow(/credentials/);
    expect(() => assertNoUrlCredentials("https://ghp_123@github.com/acme/shop.git")).toThrow(/credentials/);
    expect(() => assertNoUrlCredentials("ssh://git:pw@github.com/acme/shop.git")).toThrow(/credentials/);
  });
});
