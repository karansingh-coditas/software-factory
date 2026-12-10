import { useCallback, useEffect, useState } from "react";
import { api, TOKEN, type RunListItem, type ServerInfo } from "./api.ts";
import { StatusPill, timeAgo } from "./components.tsx";
import { RunView } from "./RunView.tsx";

function useRoute(): [string, (r: string) => void] {
  const [route, setRoute] = useState(() => location.hash.replace(/^#/, "") || "/new");
  useEffect(() => {
    const on = () => setRoute(location.hash.replace(/^#/, "") || "/new");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [route, (r) => (location.hash = r)];
}

export function App() {
  const [route, go] = useRoute();
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [info, setInfo] = useState<ServerInfo>();
  const [error, setError] = useState<string>();

  const loadRuns = useCallback(async () => {
    try {
      setRuns(await api.runs());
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

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">SF</span>Software Factory</div>
        <span className="spacer" />
        {info ? <span className="model">Model <b>{info.provider}/{info.model}</b></span> : null}
      </header>
      <aside className="sidebar">
        <div className="sidebar-head">
          <button className="btn primary block" onClick={() => go("/new")}>+ New run</button>
        </div>
        {!TOKEN ? <div className="error" style={{ margin: 10 }}>No session token. Open the UI from the URL printed by <code>factory serve</code>.</div> : null}
        {error ? <div className="error" style={{ margin: 10 }}>{error}</div> : null}
        {runs.length === 0 && !error ? <div className="empty">No runs yet.</div> : null}
        <ul className="run-list">
          {runs.map((r) => (
            <li key={r.runId}>
              <button className={`run-item ${r.runId === runId ? "active" : ""}`} onClick={() => openRun(r.runId)}>
                <div className="title">{r.summary ?? r.task.split("\n")[0]}</div>
                <div className="meta">
                  <StatusPill status={r.status} stage={r.stage} />
                  <span>{timeAgo(r.startedAt)}</span>
                </div>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <main>{runId ? <RunView key={runId} runId={runId} onNavigate={openRun} onChanged={loadRuns} /> : <NewRun onStarted={(id) => { void loadRuns(); openRun(id); }} />}</main>
    </div>
  );
}

const EXAMPLE_TASK =
  "Customers need to be able to cancel orders. Add POST /orders/:id/cancel: it cancels a placed order, returns 200 with the order (status 'cancelled'), puts the quantities back in stock and sends an 'order_cancelled' notification with { orderId }. An already cancelled order returns 409; an unknown order returns 404.";

function NewRun({ onStarted }: { onStarted: (id: string) => void }) {
  const [repo, setRepo] = useState(() => localStorage.getItem("sf.lastRepo") ?? "");
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      localStorage.setItem("sf.lastRepo", repo);
      onStarted((await api.start(repo, task)).runId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page" style={{ maxWidth: 760 }}>
      <div className="card spaced">
        <h2>Start a run</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          The factory clones the repository, understands it, plans and implements the change on a new <span className="mono">factory/…</span> branch, reviews it,
          and stops for your approval. Nothing is pushed until you confirm.
        </p>
        <label className="field">
          Repository
          <input type="text" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="https://github.com/you/repo.git or a local path" spellCheck={false} />
          <span className="hint">Uses your machine's Git credentials for private repositories.</span>
        </label>
        <label className="field">
          What should change?
          <textarea rows={7} value={task} onChange={(e) => setTask(e.target.value)} placeholder={EXAMPLE_TASK} />
          <span className="hint">Describe the outcome; be specific about names, messages and edge cases. The factory asks only if something critical is missing.</span>
        </label>
        {error ? <div className="error">{error}</div> : null}
        <div className="row">
          <button className="btn primary" disabled={busy || !repo.trim() || !task.trim()} onClick={() => void start()}>
            {busy ? "Starting…" : "Start run"}
          </button>
        </div>
      </div>
    </div>
  );
}
