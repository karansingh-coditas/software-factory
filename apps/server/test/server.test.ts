import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "@factory/git";
import { readAudit } from "@factory/orchestrator";
import { BRIEF, closeMock, goodImplementer, setup, submit, type Conversation } from "../../cli/test/harness.ts";
import type { RunDetail } from "../src/api.ts";
import { RunManager } from "../src/manager.ts";
import { startServer, type FactoryServer } from "../src/server.ts";

let srv: FactoryServer | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
  await closeMock();
});

async function boot(script: (c: Conversation) => ReturnType<typeof submit> | undefined, custom: Conversation["role"][] = []) {
  const s = await setup(script, "node-strings", custom);
  const manager = new RunManager(s.rt, { runDefaults: { maxReviewRounds: 1 } });
  srv = await startServer({ manager });
  const api = async <T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${srv!.url}/api${path}`, {
      method,
      headers: { "x-factory-token": srv!.token, "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: (text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T };
  };
  const finish = async (runId: string) => {
    await manager.wait(runId);
    return (await api<RunDetail>("GET", `/runs/${runId}`)).json;
  };
  return { ...s, manager, api, finish };
}

describe("idle heartbeat", { timeout: 60_000 }, () => {
  it("tells the factory floor the factory is idle while no run is active", async () => {
    const beats: { auth: string | null; body: Record<string, unknown> }[] = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      beats.push({ auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("{}", { status: 202 });
    }) as typeof fetch;
    const s = await setup(() => undefined, "node-strings", [], { FACTORY_FLOOR_URL: "https://floor.example.com/v1/events", FACTORY_FLOOR_TOKEN: "ft_idle" });
    srv = await startServer({ manager: new RunManager(s.rt), heartbeatFetch: fakeFetch, idleHeartbeatEveryMs: 50 });
    await new Promise((r) => setTimeout(r, 160));
    expect(beats.length).toBeGreaterThanOrEqual(2); // one at startup, then on the interval
    expect(beats[0]!.auth).toBe("Bearer ft_idle");
    expect(beats[0]!.body).toEqual({
      type: "heartbeat",
      stage: "preflight",
      stages: expect.arrayContaining(["preflight", "prepare", "implement", "commit"]),
      status: "waiting_on_human",
      now: "Software factory is idle, waiting for a project",
      tests: { passed: 0, failed: 0 },
      human_interventions: 0,
      usage: { by_model: [] },
    });
    const res = await fetch(`${srv.url}/api/factory-status`, { headers: { "x-factory-token": srv.token } });
    expect(await res.json()).toMatchObject({ state: "idle", activeRuns: 0, heartbeats: true, lastIdleHeartbeat: { ok: true, status: 202 } });
  });
});

describe("web server API", { timeout: 180_000 }, () => {
  it("requires the session token and a local Host header", async () => {
    const { api } = await boot(() => undefined);
    expect((await fetch(`${srv!.url}/api/runs`)).status).toBe(401);
    expect((await api("GET", "/runs", undefined, { "x-factory-token": "wrong" })).status).toBe(401);
    expect((await api("GET", "/runs")).status).toBe(200);
    // DNS-rebinding style request: right token, foreign Host.
    const http = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const req = http.request(`${srv!.url}/api/runs`, { headers: { host: "evil.example.com", "x-factory-token": srv!.token } }, (res) => resolve(res.statusCode!));
      req.end();
    });
    expect(status).toBe(421);
    expect((await fetch(`${srv!.url}/api/runs?token=${srv!.token}`)).status).toBe(200);
  });

  it("runs the full journey over HTTP: start, stream, edit commit, approve, confirmed push", async () => {
    const { api, finish, source, mainBefore, manager } = await boot((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)));
    const bad = await api("POST", "/runs", { repo: "Z:/definitely/not/here", task: "x" });
    expect(bad.status).toBe(400);

    const started = await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify trailing hyphen" });
    expect(started.status).toBe(201);
    const { runId } = started.json;
    const detail = await finish(runId);
    expect(detail.status).toBe("awaiting_approval");
    expect(detail.actions).toMatchObject({ editCommits: true, approve: true, push: false, cancel: false });
    expect(detail.brief?.summary).toBe(BRIEF.summary);
    expect(detail.commitPlan?.commits).toHaveLength(1);

    // Per-phase logs: a check's full output, and the per-turn context events the UI shows.
    const logs = readdirSync(join(manager.homeDir, "runs", runId, "logs")).filter((f) => f.endsWith(".log"));
    expect(logs.length).toBeGreaterThan(0);
    const log = await api<string>("GET", `/runs/${runId}/logs/${logs[0]}`);
    expect(log.status).toBe(200);
    expect(log.json).toBe(readFileSync(join(manager.homeDir, "runs", runId, "logs", logs[0]!), "utf8"));
    expect((await api("GET", `/runs/${runId}/logs/..%2Fmeta.json`)).status).toBe(400);
    expect((await api("GET", `/runs/${runId}/logs/nope.log`)).status).toBe(404);
    const stored = readFileSync(join(manager.homeDir, "runs", runId, "events.jsonl"), "utf8");
    expect(stored).toMatch(/"type":"turn","role":"triage","stopReason":"[a-zA-Z]+","contextTokens":\d+/);

    // The event stream replays the whole run, ending with run_end.
    const events = (await (await fetch(`${srv!.url}/api/runs/${runId}/events?token=${srv!.token}`)).text())
      .split("\n\n").filter((b) => b.startsWith("data: ")).map((b) => JSON.parse(b.slice(6)));
    expect(events.some((e) => e.type === "stage" && e.stage === "triage")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run_end", status: "awaiting_approval" });

    const diff = await api<string>("GET", `/runs/${runId}/diff`);
    expect(diff.json).toContain("+    .replace(/^-+|-+$/g, \"\");");

    const edited = await api<{ commits: { subject: string; editedByUser: boolean }[] }>("PUT", `/runs/${runId}/commit-plan`, { commits: [{ id: "C1", subject: "fix(strings): trim hyphens in slugify" }] });
    expect(edited.json.commits[0]).toMatchObject({ subject: "fix(strings): trim hyphens in slugify", editedByUser: true });

    const approved = await api<RunDetail>("POST", `/runs/${runId}/approve`);
    expect(approved.json.status).toBe("committed");
    expect(approved.json.commits?.map((c) => c.subject)).toEqual(["fix(strings): trim hyphens in slugify"]);
    expect(approved.json.actions.push).toBe(true);

    expect(approved.json.pushBase).toBe("main");
    const wrong = await api("POST", `/runs/${runId}/push`, { confirmBranch: "main" });
    expect(wrong.status).toBe(400);
    // Merging into main is confirmed by typing "main", not the factory branch; unknown targets are rejected.
    expect((await api("POST", `/runs/${runId}/push`, { confirmBranch: approved.json.branch, target: "base" })).status).toBe(400);
    expect((await api("POST", `/runs/${runId}/push`, { confirmBranch: "main", target: "elsewhere" })).status).toBe(400);
    expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);
    const pushed = await api<{ detail: RunDetail }>("POST", `/runs/${runId}/push`, { confirmBranch: approved.json.branch });
    expect(pushed.status).toBe(200);
    expect(pushed.json.detail.status).toBe("pushed");
    expect((await git(source, ["rev-parse", `refs/heads/${approved.json.branch}`])).stdout.trim()).toBe(approved.json.commits![0]!.sha);
    expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);

    const list = await api<{ runId: string; status: string }[]>("GET", "/runs");
    expect(list.json.find((r) => r.runId === runId)?.status).toBe("pushed");
  });

  it("looks a repository up (name + branches) and runs on the branch the user picked", async () => {
    const { api, finish, source, mainBefore, manager } = await boot((c) => (c.role === "triage" ? submit(BRIEF) : goodImplementer(c)));
    await git(source, ["branch", "zeta", "main"]);
    await git(source, ["switch", "-q", "-c", "dev", "main"]);
    await git(source, ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "--allow-empty", "-m", "dev work"]);
    const devSha = (await git(source, ["rev-parse", "HEAD"])).stdout.trim();
    await git(source, ["switch", "-q", "main"]);

    const info = await api<{ name: string; defaultBranch: string; branches: string[]; empty: boolean }>("POST", "/repos/inspect", { repo: source });
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({ name: basename(source), defaultBranch: "main", branches: ["main", "dev", "zeta"], empty: false });
    expect((await api("POST", "/repos/inspect", { repo: "Z:/definitely/not/here" })).status).toBe(400);

    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, branch: "dev", task: "Fix slugify trailing hyphen" })).json;
    const detail = await finish(runId);
    expect(detail.status).toBe("awaiting_approval");
    expect(detail.baseBranch).toBe("dev");
    const approved = await api<RunDetail>("POST", `/runs/${runId}/approve`);
    expect(approved.json.status).toBe("committed");
    const ws = join(manager.homeDir, "runs", runId, "workspace");
    expect((await git(ws, ["rev-parse", `${approved.json.commits![0]!.sha}^`])).stdout.trim()).toBe(devSha);
    expect((await git(source, ["rev-parse", "main"])).stdout.trim()).toBe(mainBefore);

    const missing = await finish((await api<{ runId: string }>("POST", "/runs", { repo: source, branch: "nope", task: "x" })).json.runId);
    expect(missing.status).toBe("failed");
    expect(missing.error).toMatch(/Branch "nope" does not exist/);
  });

  it("answers clarifying questions by starting a follow-up run that carries the answers", async () => {
    const question = {
      id: "Q1", kind: "decision", context: "Two styles", question: "Keep unicode letters?", blocking: true,
      options: [{ id: "keep", label: "Keep them", tradeoffs: "i18n friendly" }, { id: "strip", label: "Strip them", tradeoffs: "ASCII only" }],
    };
    let triageCalls = 0;
    const { api, finish, source } = await boot((c) => {
      if (c.role !== "triage") return goodImplementer(c);
      triageCalls++;
      return submit(c.lastUser.includes("Answers to your earlier questions") ? BRIEF : { ...BRIEF, questions: [question] });
    });
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    const first = await finish(runId);
    expect(first.status).toBe("needs_input");
    expect(first.actions.answer).toBe(true);
    expect(first.questions?.[0]?.question).toBe("Keep unicode letters?");

    expect((await api("POST", `/runs/${runId}/answer`, { answers: {} })).status).toBe(400); // blocking question unanswered
    const follow = await api<{ runId: string }>("POST", `/runs/${runId}/answer`, { answers: { Q1: "strip" } });
    expect(follow.status).toBe(201);
    const child = await finish(follow.json.runId);
    expect(child.parentRunId).toBe(runId);
    expect(child.status).toBe("awaiting_approval");
    expect(child.task).toMatch(/Answers to your earlier questions[\s\S]*Keep unicode letters\?\s+Answer: Strip them \(ASCII only\)/);
    expect(triageCalls).toBe(2);
  });

  it("lets a human accept an escalated change, then approve it", async () => {
    const { api, finish, source } = await boot((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "reviewer") return submit({ findings: [], coverage: [{ requirementId: "R1", status: "missing", evidence: "not convinced" }] });
      if (/Reviewers found problems/.test(c.lastUser)) return submit({ unitId: "review", status: "done", filesChanged: ["src/strings.js"], summary: "no-op", testsAddedOrUpdated: [] });
      return goodImplementer(c);
    }, ["reviewer"]);
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    const d = await finish(runId);
    expect(d.status).toBe("escalated");
    expect(d.actions).toMatchObject({ accept: true, retry: true, approve: false });
    expect(d.escalation?.reason).toMatch(/Blocking review findings remain/);
    expect(d.commitPlan?.commits.at(-1)?.body).toMatch(/Review notes \(accepted\)/);

    const accepted = await api<RunDetail>("POST", `/runs/${runId}/accept`);
    expect(accepted.json.status).toBe("awaiting_approval");
    expect(accepted.json.escalation?.acceptedBy).toMatch(/\(web\)$/);
    expect((await api<RunDetail>("POST", `/runs/${runId}/approve`)).json.status).toBe("committed");
  });

  it("archives finished runs out of the list without losing data, and restores them", async () => {
    let reads = 0;
    let release = false;
    const { api, finish, source, manager } = await boot((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.lastUser.includes("[slow]") && !release) {
        reads++;
        return { toolCalls: [{ name: "read", args: { path: "README.md" } }] };
      }
      return goodImplementer(c);
    });
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    await finish(runId);

    const archived = await api<RunDetail>("POST", `/runs/${runId}/archive`);
    expect(archived.status).toBe(200);
    expect(archived.json.archived?.archivedBy).toMatch(/\(web\)$/);
    expect(archived.json.actions).toMatchObject({ archive: false, unarchive: true });
    expect((await api<{ runId: string }[]>("GET", "/runs")).json.map((r) => r.runId)).not.toContain(runId);
    expect((await api<{ runId: string }[]>("GET", "/runs?archived=1")).json.map((r) => r.runId)).toEqual([runId]);
    // Archived runs keep everything: the detail, the diff and the commit plan are still there.
    const detail = (await api<RunDetail>("GET", `/runs/${runId}`)).json;
    expect(detail.commitPlan?.commits).toHaveLength(1);
    expect((await api<string>("GET", `/runs/${runId}/diff`)).json).toContain("slugify");
    // Archiving twice is harmless; restoring brings it back.
    expect((await api("POST", `/runs/${runId}/archive`)).status).toBe(200);
    const restored = await api<RunDetail>("POST", `/runs/${runId}/unarchive`);
    expect(restored.json.archived).toBeUndefined();
    expect((await api<{ runId: string }[]>("GET", "/runs")).json.map((r) => r.runId)).toContain(runId);

    // Deleting needs the run archived first; then it is gone for good, and the audit log records it.
    expect(restored.json.actions.delete).toBe(false);
    expect((await api("DELETE", `/runs/${runId}`)).status).toBe(409);
    expect((await api<RunDetail>("POST", `/runs/${runId}/archive`)).json.actions.delete).toBe(true);
    expect((await api("DELETE", `/runs/${runId}`)).status).toBe(200);
    expect(existsSync(join(manager.homeDir, "runs", runId))).toBe(false);
    // The files themselves are removed in the background, without blocking the response.
    const trash = join(manager.homeDir, "trash");
    for (let i = 0; i < 100 && existsSync(trash) && readdirSync(trash).length; i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(trash) ? readdirSync(trash) : []).toEqual([]);
    expect((await api("GET", `/runs/${runId}`)).status).toBe(404);
    expect((await api<{ runId: string }[]>("GET", "/runs?archived=1")).json).toEqual([]);
    expect(readAudit(manager.homeDir, { runId }).map((e) => e.action)).toContain("run.delete");

    // A running run cannot be archived or deleted.
    const { runId: live } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "[slow] Fix slugify" })).json;
    while (reads === 0) await new Promise((r) => setTimeout(r, 50));
    expect((await api("POST", `/runs/${live}/archive`)).status).toBe(409);
    expect((await api("DELETE", `/runs/${live}`)).status).toBe(409);
    release = true;
    await manager.wait(live);
  });

  it("takes a change request while a run works, shows it, and refuses one after the run ends", async () => {
    let reads = 0;
    const { api, finish, source } = await boot((c) => {
      if (c.role === "triage") return submit(BRIEF);
      if (c.role === "replanner") return submit({ approach: "Fix slugify.", units: [], notes: "Covered by U1." });
      const users = c.req.body.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
      if (c.role === "implementer" && !users.includes("[Change request C1")) {
        reads++;
        return { toolCalls: [{ name: "read", args: { path: "README.md" } }] }; // busy until the change arrives
      }
      return goodImplementer(c);
    });
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    while (reads === 0) await new Promise((r) => setTimeout(r, 50));

    expect((await api("POST", `/runs/${runId}/changes`, { text: "x", mode: "sideways" })).status).toBe(400);
    expect((await api("POST", `/runs/${runId}/changes`, { text: "  " })).status).toBe(400);
    const sent = await api<{ id: string; mode: string }>("POST", `/runs/${runId}/changes`, { text: "Keep the old behaviour for empty strings." });
    expect(sent.status).toBe(202);
    expect(sent.json).toMatchObject({ id: "C1", mode: "steer" });
    const live = (await api<RunDetail>("GET", `/runs/${runId}`)).json;
    expect(live.changes?.[0]).toMatchObject({ id: "C1", text: "Keep the old behaviour for empty strings." });

    const done = await finish(runId);
    expect(done.status).toBe("awaiting_approval");
    expect(done.actions.change).toBe(false);
    expect(done.changes?.[0]).toMatchObject({ id: "C1", status: "applied", actor: expect.any(String) });
    expect(done.changes?.[0]?.seenBy).toContain("implementer");
    const late = await api<{ error: string }>("POST", `/runs/${runId}/changes`, { text: "one more" });
    expect(late.status).toBe(409);
    expect(late.json.error).toMatch(/follow-up run/);
  });

  it("answers a non-blocking question of a running run; refuses once the run has ended", async () => {
    const ask = {
      question: "Strip leading hyphens too?",
      context: "Only trailing ones are mentioned.",
      kind: "crucial_assumption",
      options: [{ id: "both", label: "Both", tradeoffs: "-" }, { id: "trailing", label: "Only trailing", tradeoffs: "-" }],
      recommendedOptionId: "both",
    };
    let reads = 0;
    const { api, finish, source } = await boot((c) => {
      if (c.role === "triage") return c.toolResults.length === 0 ? { toolCalls: [{ name: "ask_user", args: ask }] } : submit(BRIEF);
      if (c.role === "replanner") return submit({ approach: "Fix slugify.", units: [], notes: "" });
      const users = c.req.body.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
      if (c.role === "implementer" && !users.includes("Answer to Q1")) {
        reads++;
        return { toolCalls: [{ name: "read", args: { path: "README.md" } }] }; // busy until the answer arrives
      }
      return goodImplementer(c);
    });
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    while (reads === 0) await new Promise((r) => setTimeout(r, 50));

    const live = (await api<RunDetail>("GET", `/runs/${runId}`)).json;
    expect(live.actions.answerQuestions).toBe(true);
    expect(live.askedQuestions?.[0]).toMatchObject({ id: "Q1", status: "open", role: "triage" });
    expect((await api("POST", `/runs/${runId}/questions`, { questionId: "Q1", optionId: "nope" })).status).toBe(409);
    const answered = await api<{ answer: { outcome: string; changeId: string } }>("POST", `/runs/${runId}/questions`, { questionId: "Q1", optionId: "trailing" });
    expect(answered.status).toBe(200);
    expect(answered.json.answer).toMatchObject({ outcome: "sent_as_change", changeId: "C1" });

    const done = await finish(runId);
    expect(done.status).toBe("awaiting_approval");
    expect(done.actions.answerQuestions).toBe(false);
    expect(done.askedQuestions?.[0]).toMatchObject({ status: "answered", answer: { optionId: "trailing" } });
    expect((await api("POST", `/runs/${runId}/questions`, { questionId: "Q1", optionId: "both" })).status).toBe(409);
  });

  it("cancels a running run at the next stage boundary", async () => {
    let reads = 0;
    const { api, manager, source } = await boot((c) => {
      if (c.role === "triage") return submit(BRIEF);
      reads++;
      return { toolCalls: [{ name: "read", args: { path: "README.md" } }] }; // never finishes on its own
    });
    const { runId } = (await api<{ runId: string }>("POST", "/runs", { repo: source, task: "Fix slugify" })).json;
    while (reads === 0) await new Promise((r) => setTimeout(r, 50));
    expect((await api("POST", `/runs/${runId}/cancel`)).status).toBe(202);
    const result = await manager.wait(runId);
    expect(result?.status).toBe("cancelled");
    expect((await api("POST", `/runs/${runId}/cancel`)).status).toBe(409);
    const log = readFileSync(join(result!.runDir, "events.jsonl"), "utf8");
    expect(log).toContain('"type":"run_end","status":"cancelled"');
  });
});
