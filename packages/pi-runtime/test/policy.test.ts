import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkToolCall, DEFAULT_PROTECTED_WRITE_PATHS, redact, REDACTED, type ToolPolicy } from "../src/index.ts";

function setup(): { policy: ToolPolicy; root: string; ws: string } {
  const root = mkdtempSync(join(tmpdir(), "sf-policy-"));
  const ws = join(root, "repo");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "export {}");
  return {
    root,
    ws,
    policy: {
      workspaceDir: ws,
      allowedTools: ["read", "edit", "write", "grep", "find", "ls", "bash", "submit_result"],
      protectedWritePaths: DEFAULT_PROTECTED_WRITE_PATHS,
      writeExceptions: [],
    },
  };
}

describe("checkToolCall", () => {
  it("allows normal workspace access", () => {
    const { policy } = setup();
    expect(checkToolCall(policy, "read", { path: "src/a.ts" }).allow).toBe(true);
    expect(checkToolCall(policy, "write", { path: "src/new/b.ts", content: "" }).allow).toBe(true);
    expect(checkToolCall(policy, "ls", {}).allow).toBe(true);
  });

  it("blocks tools the agent was not granted", () => {
    const { policy } = setup();
    expect(checkToolCall({ ...policy, allowedTools: ["read"] }, "write", { path: "x" }).allow).toBe(false);
  });

  it("blocks path escapes, absolute paths outside, and .git", () => {
    const { policy, root } = setup();
    expect(checkToolCall(policy, "read", { path: "../outside" }).allow).toBe(false);
    expect(checkToolCall(policy, "read", { path: "src/../../outside" }).allow).toBe(false);
    expect(checkToolCall(policy, "read", { path: join(root, "x") }).allow).toBe(false);
    expect(checkToolCall(policy, "read", { path: ".git/config" }).allow).toBe(false);
    expect(checkToolCall(policy, "grep", { pattern: "x", path: ".git" }).allow).toBe(false);
  });

  it("blocks writes through a symlinked directory that points outside", () => {
    const { policy, root, ws } = setup();
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(ws, "link"), "junction");
    expect(checkToolCall(policy, "write", { path: "link/new.txt", content: "" }).allow).toBe(false);
  });

  it("protects sensitive files unless explicitly scoped", () => {
    const { policy } = setup();
    for (const p of [".env", ".env.local", ".github/workflows/ci.yml", "package-lock.json", ".pi/settings.json"]) {
      expect(checkToolCall(policy, "write", { path: p, content: "" }).allow, p).toBe(false);
    }
    expect(checkToolCall(policy, "read", { path: "package-lock.json" }).allow).toBe(true);
    expect(checkToolCall(policy, "write", { path: ".environment.ts", content: "" }).allow).toBe(true);
    const scoped = { ...policy, writeExceptions: [".github/workflows/"] };
    expect(checkToolCall(scoped, "edit", { path: ".github/workflows/ci.yml", edits: [] }).allow).toBe(true);
  });

  it("denies dangerous shell commands", () => {
    const { policy } = setup();
    for (const cmd of ["git push origin main", "git  remote add x y", "curl https://x", "sudo ls", "printenv", "echo $LLM_API_KEY", "npm publish", "rm -rf /"]) {
      expect(checkToolCall(policy, "bash", { command: cmd }).allow, cmd).toBe(false);
    }
    for (const cmd of ["npm test", "git status", "git diff", "pytest -q"]) {
      expect(checkToolCall(policy, "bash", { command: cmd }).allow, cmd).toBe(true);
    }
  });
});

describe("redact", () => {
  it("removes known secrets and common token shapes", () => {
    const out = redact("key=mysecretvalue123 gh=ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok", ["mysecretvalue123"]);
    expect(out).toBe(`key=${REDACTED} gh=${REDACTED} ok`);
  });
  it("ignores very short known values", () => {
    expect(redact("a b c", ["a"])).toBe("a b c");
  });
});
