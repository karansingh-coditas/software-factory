/** P8: pull requests for pushed runs (against a local stand-in for the GitHub REST API). */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPullRequest, githubTokenFor, loadRunState, parseGitHubRemote, readAudit, runTask, saveRunState, type RunState } from "@factory/orchestrator";
import { CredentialStore } from "@factory/config";
import { BRIEF, TASK, closeMock, goodImplementer, setup, submit } from "./harness.ts";

afterEach(closeMock);

interface Recorded { method: string; url: string; auth?: string; body?: Record<string, unknown> }

async function fakeGitHub(existing: { html_url: string; number: number }[] = []) {
  const calls: Recorded[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    calls.push({ method: req.method!, url: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), ...(raw ? { body: JSON.parse(raw) } : {}) });
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end(JSON.stringify(existing));
    const body = JSON.parse(raw) as { draft?: boolean };
    res.statusCode = 201;
    res.end(JSON.stringify({ html_url: "https://github.com/acme/shop/pull/7", number: 7, draft: !!body.draft }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { calls, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A committed run whose state pretends it was pushed to a GitHub remote. */
async function pushedRun(extraEnv: Record<string, string> = {}) {
  const s = await setup((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)), "node-strings", [], extraEnv);
  const r = await runTask({ autoCommit: true, source: s.source, task: TASK, rt: s.rt });
  expect(r.status, r.error).toBe("committed");
  const state: RunState = { ...loadRunState(r.runDir), status: "pushed", pushedAt: new Date().toISOString(), remote: { name: "origin", url: "git@github.com:acme/shop.git" } };
  saveRunState(state);
  return { s, state };
}

describe("pull requests", { timeout: 120_000 }, () => {
  it("recognises GitHub remotes in https, ssh and scp form, and nothing else", () => {
    for (const u of ["https://github.com/acme/shop.git", "https://x-access-token@github.com/acme/shop", "git@github.com:acme/shop.git", "ssh://git@github.com/acme/shop.git"]) {
      expect(parseGitHubRemote(u), u).toEqual({ host: "github.com", owner: "acme", repo: "shop" });
    }
    expect(parseGitHubRemote("https://github.example.com/team/app.git")).toEqual({ host: "github.example.com", owner: "team", repo: "app" });
    expect(parseGitHubRemote("https://gitlab.com/acme/shop.git")).toBeUndefined();
    expect(parseGitHubRemote("C:\\code\\shop")).toBeUndefined();
  });

  it("opens a PR with a description built from the run, records it, and is idempotent", async () => {
    const gh = await fakeGitHub();
    try {
      const { s, state } = await pushedRun({ FACTORY_SECRET_KEY: "pr-test-secret-key-0123456789" });
      // Token stored for the https URL is found for the ssh remote too.
      new CredentialStore(s.rt.config.homeDir, s.rt.config.secretKey).add("https://github.com/acme/", "x-access-token", "ghp_prTestToken0123456789");
      const token = githubTokenFor(s.rt.config, state.remote.url);
      expect(token).toBe("ghp_prTestToken0123456789");

      const { pr, created } = await createPullRequest(state, { token: token!, draft: true, apiBase: gh.base, actor: "tester (cli)" });
      expect(created).toBe(true);
      expect(pr).toMatchObject({ url: "https://github.com/acme/shop/pull/7", number: 7, draft: true, via: "api" });
      const post = gh.calls.find((c) => c.method === "POST")!;
      expect(post.url).toBe("/repos/acme/shop/pulls");
      expect(post.auth).toBe("Bearer ghp_prTestToken0123456789");
      expect(post.body).toMatchObject({ head: state.branch, base: "main", draft: true, title: "feat: change c1" });
      const body = String(post.body!.body);
      expect(body).toContain("## Summary");
      expect(body).toContain("**R1**");
      expect(body).toContain("### Commits");
      expect(body).toMatch(/`test`: passes/);
      expect(body).toContain(state.runId);
      expect(body).not.toContain("ghp_"); // never leaks the token

      // Recorded in state and the audit log; a second call reuses it without calling GitHub.
      const after = loadRunState(state.runDir);
      expect(after.pullRequest?.url).toBe(pr.url);
      expect(readAudit(s.rt.config.homeDir).some((e) => e.action === "pr.create" && e.runId === state.runId)).toBe(true);
      const n = gh.calls.length;
      expect((await createPullRequest(after, { token: token!, apiBase: gh.base })).created).toBe(false);
      expect(gh.calls).toHaveLength(n);
    } finally {
      await gh.close();
    }
  });

  it("reuses a PR that is already open for the branch", async () => {
    const gh = await fakeGitHub([{ html_url: "https://github.com/acme/shop/pull/3", number: 3 }]);
    try {
      const { state } = await pushedRun();
      const { pr } = await createPullRequest(state, { token: "t", apiBase: gh.base });
      expect(pr.number).toBe(3);
      expect(gh.calls.some((c) => c.method === "POST")).toBe(false);
    } finally {
      await gh.close();
    }
  });

  it("refuses runs that are not pushed, non-GitHub remotes, and missing credentials", async () => {
    const { state } = await pushedRun();
    await expect(createPullRequest({ ...state, status: "committed" }, { token: "t" })).rejects.toThrow(/push the branch first/);
    await expect(createPullRequest({ ...state, remote: { name: "origin", url: "https://gitlab.com/a/b.git" } }, { token: "t" })).rejects.toThrow(/GitHub only/);
    await expect(createPullRequest({ ...state, defaultBranch: null }, { token: "t" })).rejects.toThrow(/no default branch/);
    await expect(createPullRequest(state, { allowGh: false })).rejects.toThrow(/factory credentials add https:\/\/github\.com\/acme\//);
  });
});
