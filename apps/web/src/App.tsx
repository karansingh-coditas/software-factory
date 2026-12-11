import { useCallback, useEffect, useState } from "react";
import { api, TOKEN, type RunListItem, type ServerInfo, type SourceInfo } from "./api.ts";
import { StatusPill, timeAgo } from "./components.tsx";
import { RunView } from "./RunView.tsx";
import { Metrics } from "./Metrics.tsx";
import { McpPage, McpSummary } from "./Mcp.tsx";

function useRoute(): [string, (r: string) => void] {
  const [route, setRoute] = useState(() => location.hash.replace(/^#/, "") || "/new");
  useEffect(() => {
    const on = () => setRoute(location.hash.replace(/^#/, "") || "/new");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [route, (r) => (location.hash = r)];
}

/** Finished with nothing left for a human to do: safe to sweep into the archive in bulk. */
const FINISHED = new Set(["pushed", "failed", "cancelled", "no_changes", "validation_failed", "blocked_by_hygiene"]);

export function App() {
  const [route, go] = useRoute();
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [archived, setArchived] = useState<RunListItem[]>([]);
  const [view, setView] = useState<"runs" | "archive">("runs");
  const [info, setInfo] = useState<ServerInfo>();
  const [error, setError] = useState<string>();
  const [sweeping, setSweeping] = useState(false);

  const loadRuns = useCallback(async () => {
    try {
      const [active, arch] = await Promise.all([api.runs(false), api.runs(true)]);
      setRuns(active);
      setArchived(arch);
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void api.info().then(setInfo).catch((e: Error) => setError(e.message));
    void loadRuns();
    const t = window.setInterval(() => void loadRuns(), 4000);
    return () => window.clearInterval(t);
  }, [loadRuns]);

  const runId = /^\/runs\/([\w-]+)/.exec(route)?.[1];
  const openRun = useCallback((id: string) => go(`/runs/${id}`), [go]);
  const finished = runs.filter((r) => FINISHED.has(r.status));
  const list = view === "runs" ? runs : archived;

  const archiveFinished = async () => {
    if (!window.confirm(`Archive ${finished.length} finished run${finished.length === 1 ? "" : "s"}? Runs waiting for you are kept. Nothing is deleted.`)) return;
    setSweeping(true);
    try {
      for (const r of finished) await api.archive(r.runId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSweeping(false);
      await loadRuns();
    }
  };

  const deleteArchived = async () => {
    const n = archived.length;
    if (!window.confirm(`Permanently delete ${n} archived run${n === 1 ? "" : "s"}? Their workspaces, diffs and logs are removed from disk. This cannot be undone.`)) return;
    const doomed = archived;
    // Leave an open run page first, and drop the runs from the list right away.
    if (runId && doomed.some((r) => r.runId === runId)) go("/new");
    setArchived([]);
    setSweeping(true);
    try {
      const results = await Promise.allSettled(doomed.map((r) => api.deleteRun(r.runId)));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length) setError(`${failed.length} run${failed.length === 1 ? "" : "s"} could not be deleted: ${(failed[0]!.reason as Error).message}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSweeping(false);
      await loadRuns();
    }
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">SF</span>Software Factory</div>
        <span className="spacer" />
        {info ? <span className="model">Model <b>{info.provider}/{info.model}</b></span> : null}
      </header>
      <aside className="sidebar">
        <div className="sidebar-head">
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" style={{ flex: 1 }} onClick={() => go("/new")}>+ New run</button>
            <button className={`btn ${route === "/metrics" ? "active" : ""}`} onClick={() => go("/metrics")}>Metrics</button>
            <button className={`btn ${route === "/mcp" ? "active" : ""}`} onClick={() => go("/mcp")} title="MCP servers the agents can use">MCP</button>
          </div>
          <div className="segmented" role="tablist" style={{ marginTop: 10 }}>
            <button role="tab" aria-selected={view === "runs"} className={view === "runs" ? "active" : ""} onClick={() => setView("runs")}>
              Runs <span className="count">{runs.length}</span>
            </button>
            <button role="tab" aria-selected={view === "archive"} className={view === "archive" ? "active" : ""} onClick={() => setView("archive")}>
              Archive <span className="count">{archived.length}</span>
            </button>
          </div>
        </div>
        {!TOKEN ? <div className="error" style={{ margin: 10 }}>No session token. Open the UI from the URL printed by <code>factory serve</code>.</div> : null}
        {error ? <div className="error" style={{ margin: 10 }}>{error}</div> : null}
        {list.length === 0 && !error ? (
          <div className="empty">{view === "runs" ? "No runs yet." : "The archive is empty. Archived runs keep all their data and can be restored, or deleted for good."}</div>
        ) : null}
        <ul className="run-list">
          {list.map((r) => (
            <li key={r.runId}>
              <button className={`run-item ${r.runId === runId ? "active" : ""}`} onClick={() => openRun(r.runId)}>
                <div className="title">{r.summary ?? r.task.split("\n")[0]}</div>
                <div className="meta">
                  <StatusPill status={r.status} stage={r.stage} />
                  <span>{timeAgo(view === "archive" && r.archived ? r.archived.archivedAt : r.startedAt)}</span>
                </div>
              </button>
            </li>
          ))}
        </ul>
        {view === "runs" && finished.length > 0 ? (
          <div className="sidebar-foot">
            <button className="btn block" disabled={sweeping} onClick={() => void archiveFinished()}>
              {sweeping ? "Archiving…" : `Archive ${finished.length} finished run${finished.length === 1 ? "" : "s"}`}
            </button>
          </div>
        ) : null}
        {view === "archive" && archived.length > 0 ? (
          <div className="sidebar-foot">
            <button className="btn block danger" disabled={sweeping} onClick={() => void deleteArchived()}>
              {sweeping ? "Deleting…" : `Delete ${archived.length} archived run${archived.length === 1 ? "" : "s"}`}
            </button>
          </div>
        ) : null}
      </aside>
      <main>{route === "/metrics" ? <Metrics onOpen={openRun} /> : route === "/mcp" ? <McpPage /> : runId ? <RunView key={runId} runId={runId} onNavigate={openRun} onChanged={loadRuns} archivedInList={archived.some((r) => r.runId === runId)} /> : <NewRun onStarted={(id) => { void loadRuns(); openRun(id); }} />}</main>
    </div>
  );
}

/** Where the repository's install/test scripts will run, and the trust box when that is this machine. */
function SandboxNotice({ info, remote, trusted, setTrusted }: { info: ServerInfo | undefined; remote: boolean; trusted: boolean; setTrusted: (v: boolean) => void }) {
  if (!info) return null;
  if (info.sandbox === "container") return <div className="notice ok">🛡 The repository's install and test scripts run in an isolated container (no network during checks).</div>;
  if (info.sandbox === "refuse") return <div className="error">Container isolation is required (FACTORY_SANDBOX=container) but no Docker/Podman engine was found.</div>;
  return (
    <div className="notice warn">
      <b>Not isolated:</b> repository scripts run on this machine as you (hardened environment). Container isolation is off (FACTORY_SANDBOX=host).
      {remote ? (
        <label className="check">
          <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} /> I trust this repository to run its scripts on my machine
          {info.untrustedPolicy === "refuse" && !trusted ? <span className="hint"> (required: untrusted remote repositories are refused)</span> : null}
        </label>
      ) : null}
    </div>
  );
}

const EXAMPLE_TASK =
  "Customers need to be able to cancel orders. Add POST /orders/:id/cancel: it cancels a placed order, returns 200 with the order (status 'cancelled'), puts the quantities back in stock and sends an 'order_cancelled' notification with { orderId }. An already cancelled order returns 409; an unknown order returns 404.";

function NewRun({ onStarted }: { onStarted: (id: string) => void }) {
  const [repo, setRepo] = useState(() => localStorage.getItem("sf.lastRepo") ?? "");
  /** Set once the repository was looked up: step 2 (branch + change). */
  const [project, setProject] = useState<SourceInfo>();
  const [branch, setBranch] = useState("");
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [trusted, setTrusted] = useState(false);
  const [info, setInfo] = useState<ServerInfo>();
  useEffect(() => {
    api.info().then(setInfo, () => {});
  }, []);
  const remote = /^(https?|ssh|git):\/\/|^[\w.-]+@[\w.-]+:/.test(repo.trim());

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // Step 1: look the repository up (name and branches; nothing is cloned yet).
  const lookUp = () =>
    act(async () => {
      const p = await api.inspect(repo.trim());
      localStorage.setItem("sf.lastRepo", repo.trim());
      setProject(p);
      setBranch(p.defaultBranch ?? p.branches[0] ?? "");
    });
  // Step 2: start the run on the chosen branch (the default branch needs no explicit choice).
  const start = () =>
    act(async () => {
      const chosen = branch && branch !== project?.defaultBranch ? branch : undefined;
      onStarted((await api.start(repo.trim(), task, trusted, chosen)).runId);
    });

  return (
    <div className="page" style={{ maxWidth: 760 }}>
      <div className="card spaced">
        <h2>Start a run</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          The factory clones the repository, understands it, plans and implements the change on a new <span className="mono">factory/…</span> branch, reviews it,
          and stops for your approval. Nothing is pushed until you confirm.
        </p>
        {!project ? (
          <>
            <label className="field">
              Repository
              <input
                type="text"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && repo.trim() && !busy) void lookUp();
                }}
                placeholder="https://github.com/you/repo.git or a local path"
                spellCheck={false}
                autoFocus
              />
              <span className="hint">Private repositories: a token stored with <span className="mono">factory credentials add</span>, otherwise your machine's Git credentials.</span>
            </label>
            {error ? <div className="error">{error}</div> : null}
            <div className="row">
              <button className="btn primary" disabled={busy || !repo.trim()} onClick={() => void lookUp()}>
                {busy ? "Looking up…" : "Continue"}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="project">
              <div className="project-icon" aria-hidden>{project.name.slice(0, 1).toUpperCase()}</div>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="project-name">
                  {project.owner ? <span className="muted">{project.owner} / </span> : null}
                  {project.name}
                </div>
                <div className="mono muted project-source" title={project.source}>{project.source}</div>
              </div>
              <button className="btn" disabled={busy} onClick={() => { setProject(undefined); setError(undefined); }}>Change</button>
            </div>
            {project.empty ? (
              <div className="notice ok">This repository is empty: the factory sets up a new project in it.</div>
            ) : (
              <label className="field">
                Branch
                <select value={branch} onChange={(e) => setBranch(e.target.value)}>
                  {project.branches.map((b) => (
                    <option key={b} value={b}>{b}{b === project.defaultBranch ? " (default)" : ""}</option>
                  ))}
                </select>
                <span className="hint">
                  Work starts from this branch, and the pull request targets it. {project.branches.length} branch{project.branches.length === 1 ? "" : "es"} found.
                </span>
              </label>
            )}
            <SandboxNotice info={info} remote={remote} trusted={trusted} setTrusted={setTrusted} />
            <McpSummary />
            <label className="field">
              What should change?
              <textarea rows={7} value={task} onChange={(e) => setTask(e.target.value)} placeholder={EXAMPLE_TASK} autoFocus />
              <span className="hint">Describe the outcome; be specific about names, messages and edge cases. The factory asks only if something critical is missing.</span>
            </label>
            {error ? <div className="error">{error}</div> : null}
            <div className="row">
              <button className="btn primary" disabled={busy || !task.trim() || (!project.empty && !branch)} onClick={() => void start()}>
                {busy ? "Starting…" : "Start run"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
