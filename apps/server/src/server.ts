/**
 * Factory web server (BLUEPRINT §1, §10): REST API + Server-Sent Events + the built web UI.
 *
 * Local-only security (real authentication is Phase 6):
 *   - listens on 127.0.0.1 only;
 *   - rejects requests whose Host header is not localhost/127.0.0.1 (blocks DNS-rebinding attacks);
 *   - every /api request needs the per-process session token (header X-Factory-Token, or ?token= for
 *     EventSource). The token is injected into the served page; other origins cannot read it.
 */
import { createMcpApi } from "./mcp.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import {
  acceptEscalation,
  approveCommits,
  archiveRun,
  unarchiveRun,
  deleteArchivedRun,
  isArchived,
  purgeTrash,
  findRunDir,
  grantPushApproval,
  loadCommitPlan,
  loadRunState,
  mergeIntoNext,
  pushRun,
  pushTargetBranch,
  credentialFor,
  computeStats,
  createPullRequest,
  idleHeartbeat,
  sendHeartbeat,
  githubTokenFor,
  inspectSource,
  audit,
  saveCommitPlan,
  taskWithAnswers,
  taskWithGuidance,
  type HeartbeatResult,
  type RunMeta,
  type RunResult,
} from "@factory/orchestrator";
import { detectContainerEngine } from "@factory/validation";
import { RepoEnvStore } from "@factory/config";
import type { FactoryStatus, RepoEnvView, ServerInfo, StatsResponse } from "./api.ts";
import { HttpError, RunManager } from "./manager.ts";
import { listRunItems, runDetail, runDiff, runsDir, storedEvents } from "./views.ts";

export interface ServerOptions {
  manager: RunManager;
  /** Directory with the built UI (index.html + assets). Optional for API-only use. */
  webDir?: string;
  port?: number;
  token?: string;
  /** Test hook: GitHub API base URL. */
  githubApiBase?: string;
  /** Test hooks for the idle heartbeat: interval and fetch. */
  idleHeartbeatEveryMs?: number;
  heartbeatFetch?: typeof fetch;
}

export interface FactoryServer {
  url: string;
  token: string;
  server: Server;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2",
};

const WEB_ACTOR = () => `${userInfo().username} (web)`;
/** Container engine detection, once per process (it shells out). */
let engineProbe: Promise<"docker" | "podman" | undefined> | undefined;

const ALLOWED_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function send(res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8") {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(data);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, "Request body too large");
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `"${name}" is required`);
  return v;
};
/** An optional string field: absent/empty → undefined, anything else must be a string. */
const optStr = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new HttpError(400, `"${name}" must be a string`);
  return v.trim() || undefined;
};

function tokensEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startServer(opts: ServerOptions): Promise<FactoryServer> {
  const { manager } = opts;
  const token = opts.token ?? randomBytes(24).toString("hex");
  const homeDir = manager.homeDir;
  const webDir = opts.webDir && existsSync(join(opts.webDir, "index.html")) ? resolve(opts.webDir) : undefined;
  void purgeTrash(homeDir); // leftovers of deletions interrupted by a previous shutdown
  const mcpApi = createMcpApi(manager.runtime);
  const floor = manager.config.reports?.heartbeat;
  let lastIdleBeat: HeartbeatResult | undefined;

  const runDirOf = (id: string) => {
    if (!/^[\w-]+$/.test(id)) throw new HttpError(400, "Invalid run id");
    return findRunDir(homeDir, id);
  };
  const metaOf = (id: string): RunMeta => JSON.parse(readFileSync(join(runDirOf(id), "meta.json"), "utf8")) as RunMeta;
  const summaryOf = (id: string): RunResult | undefined => {
    const f = join(runDirOf(id), "artifacts", "run_summary.json");
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as RunResult) : undefined;
  };
  /** A follow-up starts from the same branch as the run it continues. */
  const followupBase = (id: string) => {
    const b = metaOf(id).baseBranch;
    return b ? { baseBranch: b } : {};
  };
  const repoEnvStore = () => new RepoEnvStore(homeDir, manager.config.secretKey);
  const repoEnvView = (source: string): RepoEnvView => {
    if (!manager.config.secretKey) return { storage: false };
    const info = repoEnvStore().info(source);
    return { storage: true, ...(info ? { saved: { names: info.names, updatedAt: info.updatedAt } } : {}) };
  };
  const resolveSource = (repo: string) => {
    const r = repo.trim();
    if (/^(https?:\/\/|git@|ssh:\/\/)/.test(r)) return r;
    if (existsSync(r)) return resolve(r);
    throw new HttpError(400, `Repository "${r}" is not a URL and does not exist locally`);
  };

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
    const method = req.method ?? "GET";
    const route = `${method} /${parts.map((p, i) => (i === 1 && parts[0] === "runs" ? ":id" : p)).join("/")}`;
    const id = parts[1] ?? "";

    // A check's full output: GET /runs/:id/logs/<name>.log (last 200 KB).
    if (method === "GET" && parts[0] === "runs" && parts[2] === "logs" && parts.length === 4) {
      const name = decodeURIComponent(parts[3]!);
      if (!/^[\w.-]+\.log$/.test(name)) throw new HttpError(400, "Invalid log name");
      const file = join(runDirOf(id), "logs", name);
      if (!existsSync(file)) throw new HttpError(404, "No such log");
      const buf = readFileSync(file);
      const max = 200_000;
      const text = buf.length > max ? `… (first ${buf.length - max} bytes omitted)\n${buf.subarray(buf.length - max).toString("utf8")}` : buf.toString("utf8");
      return send(res, 200, text, "text/plain; charset=utf-8");
    }

    const mcp = await mcpApi(method, parts, () => readBody(req));
    if (mcp) return send(res, mcp.status, mcp.body);

    switch (route) {
      case "GET /info": {
        const sec = manager.config.security;
        const engine = sec.sandbox === "host" ? undefined : await (engineProbe ??= detectContainerEngine(sec.containerEngine));
        const info: ServerInfo = {
          model: manager.model.modelId,
          provider: manager.model.provider,
          homeDir,
          maxConcurrent: manager.maxConcurrent,
          sandbox: engine ? "container" : sec.sandbox === "container" ? "refuse" : "host",
          untrustedPolicy: sec.untrusted,
        };
        return send(res, 200, info);
      }
      case "GET /factory-status": {
        const activeRuns = manager.activeIds().length;
        const body: FactoryStatus = {
          state: activeRuns ? "working" : "idle",
          activeRuns,
          now: activeRuns ? `${activeRuns} run${activeRuns === 1 ? "" : "s"} working` : idleHeartbeat().now,
          heartbeats: !!floor,
          ...(lastIdleBeat ? { lastIdleHeartbeat: lastIdleBeat } : {}),
        };
        return send(res, 200, body);
      }
      case "GET /stats": {
        const days = Number(url.searchParams.get("since") ?? "");
        const { runs, ...rest } = computeStats(homeDir, Number.isFinite(days) && days > 0 ? { sinceDays: days } : {});
        const recent = runs.filter((r) => r.outcome !== "running").slice(-40).map(({ runId, startedAt, repo, model, status, inputTokens, outputTokens, durationMs }) => ({ runId, startedAt, repo, model, status, inputTokens, outputTokens, durationMs }));
        const body: StatsResponse = { ...rest, recent };
        return send(res, 200, body);
      }
      case "GET /runs":
        return send(res, 200, listRunItems(homeDir, manager, { archived: url.searchParams.get("archived") === "1" }));
      case "POST /repos/inspect": {
        // Name and branches of a repository, before a run is started on it (no clone).
        const body = await readBody(req);
        const source = resolveSource(str(body.repo, "repo"));
        return send(res, 200, { ...(await inspectSource(manager.config, source)), env: repoEnvView(source) });
      }
      case "POST /repos/env": {
        // Save (or replace) the repository's .env. Values are encrypted; only names come back.
        const body = await readBody(req);
        const source = resolveSource(str(body.repo, "repo"));
        const saved = repoEnvStore().set(source, str(body.content, "content"));
        audit(homeDir, { actor: WEB_ACTOR(), action: "repo_env.set", detail: { repo: saved.key, names: saved.names } });
        return send(res, 200, repoEnvView(source));
      }
      case "POST /repos/env/remove": {
        const body = await readBody(req);
        const source = resolveSource(str(body.repo, "repo"));
        if (repoEnvStore().remove(source)) audit(homeDir, { actor: WEB_ACTOR(), action: "repo_env.remove", detail: { repo: source } });
        return send(res, 200, repoEnvView(source));
      }
      case "POST /runs": {
        const body = await readBody(req);
        const baseBranch = optStr(body.branch, "branch");
        const runId = manager.start({ source: resolveSource(str(body.repo, "repo")), ...(baseBranch ? { baseBranch } : {}), task: str(body.task, "task"), trusted: body.trusted === true, actor: WEB_ACTOR() });
        return send(res, 201, { runId });
      }
      case "GET /runs/:id": {
        runDirOf(id);
        const d = await runDetail(homeDir, id, manager);
        return d ? send(res, 200, d) : send(res, 404, { error: "Run not found" });
      }
      case "GET /runs/:id/diff":
        runDirOf(id);
        return send(res, 200, await runDiff(homeDir, id), "text/plain; charset=utf-8");
      case "GET /runs/:id/events":
        return streamEvents(req, res, id);
      case "POST /runs/:id/archive": {
        const dir = runDirOf(id);
        if (manager.isActive(id)) throw new HttpError(409, "A running run cannot be archived; cancel it or wait for it to finish");
        archiveRun(dir, WEB_ACTOR());
        return send(res, 200, await runDetail(homeDir, id, manager));
      }
      case "POST /runs/:id/unarchive":
        unarchiveRun(runDirOf(id), WEB_ACTOR());
        return send(res, 200, await runDetail(homeDir, id, manager));
      case "DELETE /runs/:id": {
        const dir = runDirOf(id);
        if (manager.isActive(id)) throw new HttpError(409, "A running run cannot be deleted");
        if (!isArchived(dir)) throw new HttpError(409, "Only archived runs can be deleted; archive the run first");
        // The run is gone from the list now; its files are removed in the background.
        deleteArchivedRun(dir, WEB_ACTOR()).removed.catch((e: Error) => console.warn(`Could not fully remove run ${id}: ${e.message}`));
        return send(res, 200, { ok: true });
      }
      case "POST /runs/:id/changes": {
        // A change request while the run works: "steer" (default) or "interrupt" (stop the current step).
        const body = await readBody(req);
        const mode = body.mode === undefined ? "steer" : body.mode;
        if (mode !== "steer" && mode !== "interrupt") throw new HttpError(400, 'mode must be "steer" or "interrupt"');
        const change = manager.requestChange(id, str(body.text, "text"), { mode, actor: WEB_ACTOR() });
        return send(res, 202, change);
      }
      case "POST /runs/:id/questions": {
        // Answer a non-blocking question: { questionId, optionId? , text? }.
        const body = await readBody(req);
        const q = manager.answerQuestion(id, str(body.questionId, "questionId"), { ...(optStr(body.optionId, "optionId") ? { optionId: optStr(body.optionId, "optionId")! } : {}), ...(optStr(body.text, "text") ? { text: optStr(body.text, "text")! } : {}) }, WEB_ACTOR());
        return send(res, 200, q);
      }
      case "POST /runs/:id/cancel":
        if (!manager.cancel(id)) throw new HttpError(409, "Run is not running");
        return send(res, 202, { ok: true });
      case "POST /runs/:id/answer": {
        const body = await readBody(req);
        const summary = summaryOf(id);
        if (summary?.status !== "needs_input" || !summary.questions?.length) throw new HttpError(409, "This run is not waiting for answers");
        const answers = (body.answers ?? {}) as Record<string, string>;
        const task = taskWithAnswers(metaOf(id).task, summary.questions, answers);
        const runId = manager.start({ source: metaOf(id).source, ...followupBase(id), task, parentRunId: id, trusted: metaOf(id).trusted === true, actor: WEB_ACTOR() });
        return send(res, 201, { runId });
      }
      case "POST /runs/:id/retry": {
        const body = await readBody(req);
        const task = taskWithGuidance(metaOf(id).task, str(body.guidance, "guidance"), summaryOf(id)?.error);
        const runId = manager.start({ source: metaOf(id).source, ...followupBase(id), task, parentRunId: id, trusted: metaOf(id).trusted === true, actor: WEB_ACTOR() });
        return send(res, 201, { runId });
      }
      case "POST /runs/:id/accept": {
        acceptEscalation(loadRunState(runDirOf(id)), WEB_ACTOR());
        return send(res, 200, await runDetail(homeDir, id, manager));
      }
      case "PUT /runs/:id/commit-plan": {
        const body = await readBody(req);
        const state = loadRunState(runDirOf(id));
        if (state.status !== "awaiting_approval") throw new HttpError(409, `Run is ${state.status}; the plan can only be edited before approval`);
        const plan = loadCommitPlan(state);
        const edits = Array.isArray(body.commits) ? (body.commits as { id: string; subject?: string; body?: string }[]) : [];
        for (const e of edits) {
          const c = plan.commits.find((x) => x.id === e.id);
          if (!c) throw new HttpError(400, `No commit ${e.id}`);
          if (typeof e.subject === "string" && e.subject.trim() !== c.subject) {
            c.subject = e.subject.trim();
            c.editedByUser = true;
          }
          if (typeof e.body === "string" && e.body.trim() !== c.body) {
            c.body = e.body.trim();
            c.editedByUser = true;
          }
        }
        saveCommitPlan(state, plan);
        return send(res, 200, plan);
      }
      case "POST /runs/:id/commit-plan/merge": {
        const body = await readBody(req);
        const state = loadRunState(runDirOf(id));
        if (state.status !== "awaiting_approval") throw new HttpError(409, `Run is ${state.status}`);
        const plan = mergeIntoNext(loadCommitPlan(state), str(body.id, "id"));
        saveCommitPlan(state, plan);
        return send(res, 200, plan);
      }
      case "POST /runs/:id/approve": {
        await approveCommits(loadRunState(runDirOf(id)), WEB_ACTOR());
        return send(res, 200, await runDetail(homeDir, id, manager));
      }
      case "POST /runs/:id/pr": {
        const body = await readBody(req);
        const state = loadRunState(runDirOf(id));
        const { pr } = await createPullRequest(state, {
          draft: body.draft === true,
          actor: WEB_ACTOR(),
          ...(githubTokenFor(manager.config, state.remote.url) ? { token: githubTokenFor(manager.config, state.remote.url)! } : {}),
          ...(opts.githubApiBase ? { apiBase: opts.githubApiBase } : {}),
        });
        return send(res, 200, { pullRequest: pr, detail: await runDetail(homeDir, id, manager) });
      }
      case "POST /runs/:id/push": {
        const body = await readBody(req);
        const state = loadRunState(runDirOf(id));
        const target = body.target === undefined ? "branch" : body.target;
        if (target !== "branch" && target !== "base") throw new HttpError(400, 'target must be "branch" or "base"');
        // The typed branch name (the one that will change on the remote) is the human confirmation; it
        // becomes a single-use approval token for exactly that target.
        const expected = pushTargetBranch(state, target);
        if (!expected) throw new HttpError(400, "This run has no base branch to merge into");
        if (str(body.confirmBranch, "confirmBranch") !== expected) throw new HttpError(400, "The branch name you typed does not match");
        const approval = grantPushApproval(state, WEB_ACTOR(), new Date(), target);
        const { output } = await pushRun(state, approval, new Date(), credentialFor(manager.config, state.remote.url), target);
        return send(res, 200, { output, detail: await runDetail(homeDir, id, manager) });
      }
      default:
        return send(res, 404, { error: `No route ${method} ${url.pathname}` });
    }
  }

  function streamEvents(req: IncomingMessage, res: ServerResponse, id: string) {
    runDirOf(id);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const write = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const live = manager.subscribe(id, (e) => {
      write(e);
      if (e.type === "run_end") res.end();
    });
    if (live) {
      for (const e of live.replay) write(e);
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      req.on("close", () => {
        clearInterval(ping);
        live.unsubscribe();
      });
    } else {
      for (const e of storedEvents(homeDir, id)) write(e);
      res.write("event: closed\ndata: {}\n\n");
      res.end();
    }
  }

  function serveStatic(res: ServerResponse, pathname: string) {
    if (!webDir) return send(res, 404, "The web UI is not built. Run: npm run web:build", "text/plain; charset=utf-8");
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([\\/])+/, "");
    let file = resolve(webDir, rel);
    if (!file.startsWith(webDir + sep) && file !== webDir) return send(res, 403, "Forbidden", "text/plain");
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(webDir, "index.html"); // SPA routes
    let body: string | Buffer = readFileSync(file);
    const type = MIME[extname(file)] ?? "application/octet-stream";
    if (file.endsWith("index.html")) body = body.toString("utf8").replace("__FACTORY_TOKEN__", token);
    res.writeHead(200, {
      "content-type": type,
      "cache-control": file.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      ...(file.endsWith("index.html") ? { "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'" } : {}),
    });
    res.end(body);
  }

  const server = createServer(async (req, res) => {
    try {
      if (!ALLOWED_HOSTS.test(req.headers.host ?? "")) return send(res, 421, { error: "Unexpected Host header" });
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        const presented = (req.headers["x-factory-token"] as string | undefined) ?? url.searchParams.get("token") ?? "";
        if (!tokensEqual(presented, token)) return send(res, 401, { error: "Missing or invalid session token" });
        return await api(req, res, url);
      }
      if (req.method !== "GET") return send(res, 405, { error: "Method not allowed" });
      return serveStatic(res, url.pathname);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : /not found|No run matches|No runs found/i.test(String(err)) ? 404 : 400;
      if (!res.headersSent) send(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;

  // While no run is active, tell the factory floor the factory is up and idle (runs send their own heartbeats).
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  if (floor) {
    const beatIfIdle = () => {
      if (manager.activeIds().length) return;
      void sendHeartbeat(floor, idleHeartbeat(), opts.heartbeatFetch ? { fetchImpl: opts.heartbeatFetch } : {}).then((r) => {
        lastIdleBeat = r;
        if (!r.ok) console.warn(`Idle heartbeat to the factory floor failed: ${r.error}`);
      });
    };
    beatIfIdle();
    const minutes = manager.config.reports?.everyMinutes || 3;
    idleTimer = setInterval(beatIfIdle, opts.idleHeartbeatEveryMs ?? Math.round(minutes * 60_000));
    idleTimer.unref?.();
  }

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    server,
    close: () => new Promise((r) => {
      if (idleTimer) clearInterval(idleTimer);
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

export { runsDir };
