import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, streamRun, type RunDetail, type StreamEvent } from "./api.ts";
import { ActivityLog, DiffView, StatusPill, Timeline, stageLabel } from "./components.tsx";

type Navigate = (runId: string) => void;

/** Short run heading: the brief's title, else the first few words of the request (older runs). */
function runTitle(d: Pick<RunDetail, "title" | "task">): string {
  if (d.title) return d.title;
  const words = d.task.split("\n")[0]!.trim().split(/\s+/);
  return words.length > 6 ? `${words.slice(0, 6).join(" ")}…` : words.join(" ");
}

const formatTokens =(n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function RunView({ runId, onNavigate, onChanged, archivedInList }: { runId: string; onNavigate: Navigate; onChanged: () => void; archivedInList: boolean }) {
  const [detail, setDetail] = useState<RunDetail>();
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [streamDone, setStreamDone] = useState(false);
  const [error, setError] = useState<string>();
  /** Phase picked in the timeline: the Activity tab then shows only its logs, in detail. */
  const [phase, setPhase] = useState<string>();
  const refreshTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      setDetail(await api.run(runId));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [runId]);

  useEffect(() => {
    setDetail(undefined);
    setEvents([]);
    setStreamDone(false);
    void refresh();
    const close = streamRun(
      runId,
      (e) => {
        setEvents((prev) => [...prev, e]);
        // Stage completions (and change requests moving) change what the detail view shows; refresh at most once a second.
        if ((e.type === "stage" && e.status !== "start") || e.type === "run_end" || e.type === "change" || e.type === "report" || e.type === "question") {
          window.clearTimeout(refreshTimer.current);
          refreshTimer.current = window.setTimeout(() => {
            void refresh();
            if (e.type === "run_end") onChanged();
          }, e.type === "run_end" ? 50 : 1000);
        }
      },
      () => setStreamDone(true),
    );
    return () => {
      close();
      window.clearTimeout(refreshTimer.current);
    };
  }, [runId, refresh, onChanged]);

  // The run can be archived/restored from elsewhere (bulk archive in the sidebar): stay in sync.
  useEffect(() => {
    if (detail && !!detail.archived !== archivedInList) void refresh();
  }, [archivedInList, detail, refresh]);

  if (error && !detail) return <div className="page"><div className="error">{error}</div></div>;
  if (!detail) return <div className="page"><div className="muted">Loading…</div></div>;

  const after = async (p: Promise<unknown>) => {
    await p;
    await refresh();
    onChanged();
  };

  const remove = async () => {
    if (!window.confirm("Delete this run permanently? Its workspace, diff, logs and commit plan are removed from disk. This cannot be undone.")) return;
    // Leave the page first so nothing keeps showing (or polling) the run while it is removed.
    location.hash = "/new";
    try {
      await api.deleteRun(runId);
    } catch (e) {
      window.alert(`Could not delete the run: ${(e as Error).message}`);
    }
    onChanged();
  };

  return (
    <div className="page">
      <div className="card">
        <div className="run-head">
          <div className="grow">
            <h1>{runTitle(detail)}</h1>
            <p className="run-sub">{detail.summary ?? detail.task.split("\n")[0]}</p>
          </div>
          <StatusPill status={detail.status} stage={detail.stage} />
        </div>
        <div className="facts">
          <span>Repo <b className="mono">{detail.source}</b></span>
          {detail.branch ? <span>Branch <b className="mono">{detail.branch}</b>{detail.baseBranch ? <> from <b className="mono">{detail.baseBranch}</b></> : null}</span> : null}
          {detail.tier ? <span className="tier" title={detail.tierInfo?.description}>Tier <b>{detail.tierInfo?.label ?? detail.tier}</b></span> : null}
          {detail.usage ? <span><b>{detail.usage.agentCalls}</b> agent calls · <b>{formatTokens(detail.usage.inputTokens + detail.usage.outputTokens)}</b> tokens</span> : null}
          {detail.durationMs ? <span><b>{Math.round(detail.durationMs / 1000)}s</b></span> : null}
          {detail.parentRunId ? <span>Follows <a href={`#/runs/${detail.parentRunId}`}>{detail.parentRunId}</a></span> : null}
          <span className="mono">{detail.runId}</span>
        </div>
        <div style={{ marginTop: 14 }}>
          <Timeline events={events} finished={!detail.running && streamDone} selected={phase} onSelect={setPhase} />
        </div>
        {detail.actions.cancel ? (
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn danger" onClick={() => void after(api.cancel(runId))}>Cancel run</button>
            <span className="hint">Stops at the next stage boundary; nothing is committed.</span>
          </div>
        ) : null}
        {detail.actions.archive ? (
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn" onClick={() => void after(api.archive(runId))}>Archive</button>
            <span className="hint">Hides the run from the list. Nothing is deleted; you can restore it from the archive.</span>
          </div>
        ) : null}
      </div>

      <Details detail={detail} events={events} phase={phase} onClearPhase={() => setPhase(undefined)} after={after} />

      {detail.archived ? (
        <div className="card archived-banner row">
          <span className="grow">
            <b>Archived</b> {new Date(detail.archived.archivedAt).toLocaleString()} by {detail.archived.archivedBy}. Its data is kept.
          </span>
          <button className="btn" onClick={() => void after(api.unarchive(runId))}>Restore to runs</button>
          {detail.actions.delete ? <button className="btn danger" onClick={() => void remove()}>Delete permanently</button> : null}
        </div>
      ) : null}
      {error ? <div className="error">{error}</div> : null}

      <Decision detail={detail} onNavigate={onNavigate} after={after} />
    </div>
  );
}

// ── Non-blocking questions agents asked ─────────────────────────────────────

type AskedQuestion = NonNullable<RunDetail["askedQuestions"]>[number];

/** Questions an agent asked without stopping the run: the run goes on with the recommended option. */
function QuestionsTab({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const questions = detail.askedQuestions ?? [];
  if (!questions.length) return <div className="muted">The factory has not asked anything. Agents ask here when a crucial assumption or a knowledge gap could change what gets built.</div>;
  const open = questions.filter((q) => q.status === "open");
  return (
    <div>
      {open.length && detail.actions.answerQuestions ? (
        <p className="hint" style={{ marginTop: 0 }}>
          The run did not stop: it is going with the recommended option. Answer only if that is wrong. A different answer reaches the run like a change request, and the plan is updated.
        </p>
      ) : null}
      {questions.map((q) => <AskedQuestionItem key={q.id} q={q} detail={detail} after={after} />)}
    </div>
  );
}

function AskedQuestionItem({ q, detail, after }: { q: AskedQuestion; detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [choice, setChoice] = useState(q.recommendedOptionId);
  const [custom, setCustom] = useState("");
  const { busy, error, run } = useAction();
  const recommended = q.options.find((o) => o.id === q.recommendedOptionId);
  const canAnswer = q.status === "open" && detail.actions.answerQuestions;
  const outcome =
    q.answer ? (q.answer.outcome === "kept_default" ? `Answered: ${q.answer.text}` : `Answered: ${q.answer.text}, sent to the run as change ${q.answer.changeId}`)
    : q.status === "closed" ? `Not answered: the run went with "${recommended?.label}"`
    : canAnswer ? null : `Open: the run is going with "${recommended?.label}"`;
  return (
    <div className="question">
      <div className="row" style={{ gap: 8, alignItems: "baseline" }}>
        <span className="mono hint">{q.id}</span>
        <b className="grow">{q.question}</b>
        <span className="pill" title={q.kind === "knowledge_gap" ? "The agent lacked knowledge it could not look up" : "Getting this wrong would change what gets built"}>
          {q.kind === "knowledge_gap" ? "knowledge gap" : "crucial assumption"}
        </span>
      </div>
      <div className="hint" style={{ margin: "4px 0 8px", whiteSpace: "pre-wrap" }}>{q.context} <span className="mono">({q.role})</span></div>
      {canAnswer ? (
        <>
          {q.options.map((o) => (
            <label className="option" key={o.id}>
              <input type="radio" name={`${detail.runId}-${q.id}`} checked={choice === o.id} onChange={() => setChoice(o.id)} />
              <span>
                <b>{o.label}</b>{o.id === q.recommendedOptionId ? <span className="pill accent" style={{ marginLeft: 6 }}>going with this</span> : null}
                <div className="hint">{o.tradeoffs}</div>
              </span>
            </label>
          ))}
          <label className="option">
            <input type="radio" name={`${detail.runId}-${q.id}`} checked={choice === "__custom"} onChange={() => setChoice("__custom")} />
            <span className="grow">
              <b>Something else</b>
              {choice === "__custom" ? <textarea style={{ marginTop: 6 }} value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Your answer" /> : null}
            </span>
          </label>
          {error ? <div className="error">{error}</div> : null}
          <button
            className="btn primary"
            disabled={busy || (choice === "__custom" && !custom.trim())}
            onClick={() => void run(() => after(api.answerQuestion(detail.runId, q.id, choice === "__custom" ? { text: custom } : { optionId: choice })))}
          >
            {choice === q.recommendedOptionId ? "Confirm" : "Answer"}
          </button>
        </>
      ) : (
        <div className="hint">{outcome}</div>
      )}
    </div>
  );
}

// ── Mid-run change requests ─────────────────────────────────────────────────

const CHANGE_STATUS: Record<string, { label: string; cls: string; hint: string }> = {
  queued: { label: "queued", cls: "", hint: "Waiting for the next step that can take it" },
  delivered: { label: "delivered", cls: "running", hint: "An agent has taken it into account; the plan is updated at the next checkpoint" },
  applied: { label: "applied", cls: "ok", hint: "Requirements and remaining plan now include it" },
};

/** Change what a running run does, like typing to a coding agent while it works (or pressing Esc first). Sits at the bottom of the logs panel. */
function InstructionsComposer({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [text, setText] = useState("");
  const { busy, error, run } = useAction();
  if (!detail.actions.change) {
    return detail.running ? (
      <div className="composer-note hint">The run is finishing (final checks and commit preparation) and no longer takes instructions. Once it ends, start a follow-up run with your guidance.</div>
    ) : null;
  }
  const send = (mode: "steer" | "interrupt") =>
    void run(async () => {
      await after(api.requestChange(detail.runId, text, mode));
      setText("");
    });
  const ready = !busy && !!text.trim();
  return (
    <div className="composer">
      <div className="composer-label">Send additional instructions</div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Tell the factory what else to do, change, or consider…"
        aria-label="Additional instructions"
        rows={1}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (ready) send("steer");
          }
        }}
      />
      {error ? <div className="error" style={{ marginTop: 6 }}>{error}</div> : null}
      <div className="composer-foot">
        <span className="kbd-chip" title="Shift+Enter for a new line">Enter to send</span>
        <button className="btn" disabled={!ready} onClick={() => send("interrupt")} title="Stop the current step and restart it with your instructions">
          Interrupt &amp; apply now
        </button>
        <button className="btn primary" disabled={!ready} onClick={() => send("steer")} title="The running agent sees it after its current step (Enter)">
          Send
        </button>
      </div>
    </div>
  );
}

/** Instructions sent to the run so far and how far each has got. */
function InstructionsTab({ detail }: { detail: RunDetail }) {
  const changes = detail.changes ?? [];
  if (!changes.length) {
    return <div className="muted">{detail.actions.change ? "No instructions sent yet. Use the box below to add, drop or correct something without starting over." : "No instructions were sent to this run."}</div>;
  }
  return (
    <div>
      {changes.length ? (
        <ul className="changes-list" style={{ marginTop: 0 }}>
          {changes.map((c) => {
            const st = CHANGE_STATUS[c.status] ?? CHANGE_STATUS.queued!;
            return (
              <li key={c.id}>
                <span className="mono">{c.id}</span>
                <span className="text">
                  {c.text}
                  <div className="hint">
                    {new Date(c.at).toLocaleTimeString()}
                    {c.mode === "interrupt" ? " · interrupt" : ""}
                    {c.seenBy.length ? ` · seen by ${c.seenBy.join(", ")}` : ""}
                  </div>
                </span>
                <span className={`pill ${st.cls}`} title={st.hint}>{st.label}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

// ── Decision cards: what the human needs to do now ──────────────────────────

function Decision({ detail, onNavigate, after }: { detail: RunDetail; onNavigate: Navigate; after: (p: Promise<unknown>) => Promise<void> }) {
  if (detail.running) return null;
  if (detail.actions.answer) return <QuestionsCard detail={detail} onNavigate={onNavigate} />;
  if (detail.status === "escalated") return <EscalationCard detail={detail} onNavigate={onNavigate} after={after} />;
  if (detail.actions.approve) return <CommitsCard detail={detail} after={after} />;
  if (detail.actions.push) return <PushCard detail={detail} after={after} />;
  if (detail.status === "pushed") return <PushedCard detail={detail} after={after} />;
  if (detail.actions.retry) return <RetryCard detail={detail} onNavigate={onNavigate} tone={detail.status === "cancelled" || detail.status === "no_changes" ? "info" : "bad"} />;
  return null;
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (fn: () => Promise<unknown>) => {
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
  return { busy, error, run };
}

function QuestionsCard({ detail, onNavigate }: { detail: RunDetail; onNavigate: Navigate }) {
  const questions = detail.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, string>>(() =>
    Object.fromEntries(questions.map((q) => [q.id, q.recommendedOptionId ?? ""])),
  );
  const [custom, setCustom] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const final = Object.fromEntries(questions.map((q) => [q.id, answers[q.id] === "__custom" ? custom[q.id] ?? "" : answers[q.id] ?? ""]));
  const complete = questions.every((q) => !q.blocking || final[q.id]?.trim());
  return (
    <div className="card decision warn">
      <h2>❓ The factory needs your input</h2>
      <p className="muted" style={{ marginTop: 0 }}>Your answers start a follow-up run with the same task.</p>
      {questions.map((q) => (
        <div className="question" key={q.id}>
          <div style={{ fontWeight: 600 }}>{q.question}{q.blocking ? "" : <span className="hint"> (optional)</span>}</div>
          <div className="hint" style={{ margin: "4px 0 8px", whiteSpace: "pre-wrap" }}>{q.context}</div>
          {q.options.map((o) => (
            <label className="option" key={o.id}>
              <input type="radio" name={q.id} checked={answers[q.id] === o.id} onChange={() => setAnswers({ ...answers, [q.id]: o.id })} />
              <span>
                <b>{o.label}</b>{q.recommendedOptionId === o.id ? <span className="pill accent" style={{ marginLeft: 6 }}>recommended</span> : null}
                <div className="hint">{o.tradeoffs}</div>
              </span>
            </label>
          ))}
          <label className="option">
            <input type="radio" name={q.id} checked={answers[q.id] === "__custom"} onChange={() => setAnswers({ ...answers, [q.id]: "__custom" })} />
            <span className="grow">
              <b>Something else</b>
              {answers[q.id] === "__custom" ? (
                <textarea style={{ marginTop: 6 }} value={custom[q.id] ?? ""} onChange={(e) => setCustom({ ...custom, [q.id]: e.target.value })} placeholder="Your answer" />
              ) : null}
            </span>
          </label>
        </div>
      ))}
      {error ? <div className="error">{error}</div> : null}
      <button className="btn primary" disabled={busy || !complete} onClick={() => void run(async () => onNavigate((await api.answer(detail.runId, final)).runId))}>
        Continue with these answers
      </button>
    </div>
  );
}

function EscalationCard({ detail, onNavigate, after }: { detail: RunDetail; onNavigate: Navigate; after: (p: Promise<unknown>) => Promise<void> }) {
  const { busy, error, run } = useAction();
  const blocking = (detail.findings ?? []).filter((f) => f.severity === "blocking" || f.severity === "major");
  return (
    <div className="card decision warn">
      <h2>🟠 Escalated: a human decision is needed</h2>
      <p style={{ marginTop: 0 }}>{detail.error}</p>
      {blocking.length ? (
        <>
          <h3>Open findings</h3>
          {blocking.map((f, i) => (
            <div key={i} className={`finding ${f.severity}`}>
              <b>[{f.severity}/{f.concern}]</b> {f.file ? <span className="mono">{f.file}{f.line ? `:${f.line}` : ""} </span> : null}
              {f.problem}
              <div className="hint">Suggested: {f.suggestedFix}</div>
            </div>
          ))}
        </>
      ) : null}
      {error ? <div className="error">{error}</div> : null}
      {detail.actions.accept ? (
        <div className="row" style={{ margin: "12px 0" }}>
          <button className="btn primary" disabled={busy} onClick={() => void run(() => after(api.accept(detail.runId)))}>Accept the change as-is</button>
          <span className="hint">The findings stay recorded in the commit message. You still review and approve the commits next.</span>
        </div>
      ) : null}
      <RetryForm detail={detail} onNavigate={onNavigate} />
    </div>
  );
}

function RetryCard({ detail, onNavigate, tone }: { detail: RunDetail; onNavigate: Navigate; tone: string }) {
  const titles: Record<string, string> = {
    failed: "❌ The run failed",
    validation_failed: "❌ Checks kept failing",
    no_changes: "⚪ No changes were made",
    cancelled: "⏹ Cancelled",
    blocked_by_hygiene: "⛔ Blocked: the change looked like it contained a secret",
  };
  return (
    <div className={`card decision ${tone}`}>
      <h2>{titles[detail.status] ?? detail.status}</h2>
      {detail.error ? <p style={{ marginTop: 0 }}>{detail.error}</p> : null}
      <RetryForm detail={detail} onNavigate={onNavigate} />
    </div>
  );
}

function RetryForm({ detail, onNavigate }: { detail: RunDetail; onNavigate: Navigate }) {
  const [guidance, setGuidance] = useState("");
  const { busy, error, run } = useAction();
  return (
    <div className="spaced">
      <label className="field">
        Retry with guidance
        <textarea value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="e.g. The limit lives in orderService.placeOrder; check quantities before reserving stock." />
      </label>
      {error ? <div className="error">{error}</div> : null}
      <button className="btn" disabled={busy || !guidance.trim()} onClick={() => void run(async () => onNavigate((await api.retry(detail.runId, guidance)).runId))}>
        Start a new run with this guidance
      </button>
    </div>
  );
}

function CommitsCard({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const plan = detail.commitPlan!;
  const [drafts, setDrafts] = useState(() => plan.commits.map((c) => ({ id: c.id, subject: c.subject, body: c.body })));
  useEffect(() => setDrafts(plan.commits.map((c) => ({ id: c.id, subject: c.subject, body: c.body }))), [plan]);
  const { busy, error, run } = useAction();
  const dirty = drafts.some((d, i) => d.subject !== plan.commits[i]?.subject || d.body !== plan.commits[i]?.body);
  const save = () => api.editCommits(detail.runId, drafts);
  return (
    <div className="card decision info">
      <h2>📝 Review the commits, then approve</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Checks pass and review is complete. Nothing is committed until you approve; nothing is pushed until you confirm the push.
        {detail.escalation?.acceptedBy ? ` Escalation accepted by ${detail.escalation.acceptedBy}.` : ""}
      </p>
      <BaselineWarning detail={detail} />
      {plan.commits.map((c, i) => (
        <div className="commit" key={c.id}>
          <div className="row">
            <b>{c.id}</b>
            <span className="hint">units {c.unitIds.join(", ")} · +{c.insertions}/-{c.deletions}</span>
            <span className="grow" />
            {i < plan.commits.length - 1 ? (
              <button className="btn" disabled={busy} title="Combine this commit with the next one" onClick={() => void run(async () => { if (dirty) await save(); await after(api.mergeCommit(detail.runId, c.id)); })}>
                Merge into next
              </button>
            ) : null}
          </div>
          <input type="text" value={drafts[i]?.subject ?? ""} aria-label={`${c.id} subject`} onChange={(e) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, subject: e.target.value } : d)))} />
          <textarea value={drafts[i]?.body ?? ""} aria-label={`${c.id} body`} onChange={(e) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, body: e.target.value } : d)))} />
          <div className="files">{c.files.join("  ·  ")}</div>
        </div>
      ))}
      {error ? <div className="error">{error}</div> : null}
      <div className="row">
        <button className="btn" disabled={busy || !dirty} onClick={() => void run(() => after(save()))}>Save messages</button>
        <button className="btn primary" disabled={busy || drafts.some((d) => !d.subject.trim())} onClick={() => void run(async () => { if (dirty) await save(); await after(api.approve(detail.runId)); })}>
          Approve &amp; create {plan.commits.length} commit{plan.commits.length === 1 ? "" : "s"}
        </button>
      </div>
    </div>
  );
}

/** Checks that failed before the change could not validate it: make that impossible to miss. */
function BaselineWarning({ detail }: { detail: RunDetail }) {
  if (!detail.baselineFailures?.length) return null;
  return (
    <div className="error" style={{ marginBottom: 12 }}>
      <b>Not fully validated:</b> {detail.baselineFailures.join(", ")} already failed before any change, so a regression there would go unnoticed.
      Check the run's <span className="mono">logs/baseline-*.log</span> (often missing dependencies or services such as a database), and review the change carefully.
    </div>
  );
}

function CommitList({ detail }: { detail: RunDetail }) {
  if (!detail.commits?.length) return null;
  return (
    <table className="list" style={{ marginTop: 10 }}>
      <tbody>
        {detail.commits.map((c) => (
          <tr key={c.sha}>
            <td className="mono" style={{ width: 90 }}>{c.sha.slice(0, 8)}</td>
            <td>{c.subject}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PushCard({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [typed, setTyped] = useState("");
  const { busy, error, run } = useAction();
  return (
    <div className="card decision ok">
      <h2>✅ Committed. Push when ready</h2>
      <BaselineWarning detail={detail} />
      <CommitList detail={detail} />
      <p>
        This pushes <b className="mono">{detail.branch}</b> to <span className="mono">{detail.remoteUrl}</span>. Only that branch is pushed, never with
        force, and your default branch is never touched.
      </p>
      <label className="field">
        Type the branch name to confirm
        <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={detail.branch} spellCheck={false} />
      </label>
      {error ? <div className="error" style={{ marginTop: 8 }}>{error}</div> : null}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="btn primary" disabled={busy || typed !== detail.branch} onClick={() => void run(() => after(api.push(detail.runId, typed)))}>
          Push branch
        </button>
      </div>
    </div>
  );
}

function PushedCard({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [draft, setDraft] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <div className="card decision ok">
      <h2>🚀 Pushed</h2>
      <p style={{ margin: 0 }}>
        <span className="mono">{detail.branch}</span> was pushed to <span className="mono">{detail.remoteUrl}</span>
        {detail.pushedAt ? ` at ${new Date(detail.pushedAt).toLocaleString()}` : ""}.
      </p>
      <CommitList detail={detail} />
      {detail.pullRequest ? (
        <p>
          Pull request{" "}
          <a href={detail.pullRequest.url} target="_blank" rel="noreferrer">#{detail.pullRequest.number}</a>
          {detail.pullRequest.draft ? " (draft)" : ""} is open.
        </p>
      ) : detail.actions.pullRequest ? (
        <>
          <p className="hint">Open a pull request for this branch against {detail.baseBranch ? <span className="mono">{detail.baseBranch}</span> : "the default branch"}. Its description lists the requirements, commits, checks, review notes and assumptions.</p>
          {error ? <div className="error" style={{ marginBottom: 8 }}>{error}</div> : null}
          <div className="row">
            <button className="btn primary" disabled={busy} onClick={() => void run(() => after(api.pullRequest(detail.runId, draft)))}>
              {busy ? "Opening…" : "Open pull request"}
            </button>
            <label className="row hint" style={{ gap: 6 }}>
              <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> as draft
            </label>
          </div>
        </>
      ) : (
        <p className="hint">Open a pull request from it in your Git host.</p>
      )}
    </div>
  );
}

// ── Details tabs ────────────────────────────────────────────────────────────

function Details({ detail, events, phase, onClearPhase, after }: { detail: RunDetail; events: StreamEvent[]; phase?: string | undefined; onClearPhase: () => void; after: (p: Promise<unknown>) => Promise<void> }) {
  const [tab, setTab] = useState("activity");
  const [diff, setDiff] = useState<string>();
  const [tools, setTools] = useState(false);
  // Picking a phase in the timeline jumps to its logs.
  useEffect(() => {
    if (phase) setTab("activity");
  }, [phase]);
  // Fetched up front (and again as the run moves on) so the tab can be greyed out while there is no diff.
  useEffect(() => {
    let live = true;
    void api.diff(detail.runId).then((d) => live && setDiff(d)).catch(() => live && setDiff(""));
    return () => {
      live = false;
    };
  }, [detail.runId, detail.status, detail.stage, detail.running]);
  const reports = useReports(detail, events);
  const latest = reports.at(-1);
  /** Why a tab has nothing to show; undefined when it has content. Empty tabs are greyed out and say this on hover. */
  const empty: Record<string, string | undefined> = {
    activity: events.length ? undefined : "No activity yet.",
    plan: detail.brief ? undefined : "The task brief appears after triage.",
    review: detail.review ? undefined : detail.running ? "Review runs after implementation." : "This run was not reviewed.",
    changes: diff === undefined ? "Checking for changes…" : diff.trim() ? undefined : detail.running ? "The change appears once the work is done." : "This run made no changes.",
    questions: detail.askedQuestions?.length ? undefined : "The factory has not asked anything.",
    instructions: detail.changes?.length ? undefined : detail.actions.change ? "No instructions sent yet. Use the box below." : "No instructions were sent to this run.",
    status: reports.length ? undefined : detail.running ? "The first status report arrives a few minutes into the run." : "This run has no status reports.",
  };
  const tabs = [
    ["activity", "Activity"],
    ["plan", "Brief & plan"],
    ["review", `Review${detail.findings?.length ? ` (${detail.findings.length})` : ""}`],
    ["changes", "Changes"],
    ["questions", `Questions${detail.askedQuestions?.length ? ` (${detail.askedQuestions.length})` : ""}`],
    ["instructions", `Instructions${detail.changes?.length ? ` (${detail.changes.length})` : ""}`],
  ] as const;
  const openQuestions = detail.actions.answerQuestions ? (detail.askedQuestions ?? []).filter((q) => q.status === "open").length : 0;
  const tabProps = (id: string, title?: string) => {
    const reason = empty[id];
    return {
      className: `tab ${id === "status" ? "status-tab" : ""} ${tab === id ? "active" : ""} ${reason ? "empty" : ""}`,
      "aria-disabled": !!reason,
      title: reason ?? title,
      onClick: () => {
        if (!reason) setTab(id);
      },
    };
  };
  return (
    <div className="card">
      <div className="tabs">
        {tabs.map(([id, label]) => (
          <button key={id} {...tabProps(id)}>
            {label}
            {id === "questions" && openQuestions ? <span className="pill warn" style={{ marginLeft: 6 }} title="Open questions: the run is going with the recommended option">{openQuestions} open</span> : null}
          </button>
        ))}
        <span className="grow" />
        <button {...tabProps("status", latest ? `Latest status report: ${timeOf(latest.at)}` : undefined)}>
          📋 Status{latest ? <span className="pill">{timeOf(latest.at)}</span> : null}
        </button>
      </div>
      {tab === "activity" ? (
        <>
          {phase ? (
            <div className="row hint" style={{ marginBottom: 8 }}>
              <span className="grow">
                Showing only <b>{stageLabel(phase)}</b>, in detail: agent messages, cut-off replies, failed tool calls, and each check's output.
              </span>
              <button type="button" className="btn" onClick={onClearPhase}>Show all phases</button>
            </div>
          ) : (
            <label className="row hint" style={{ marginBottom: 8 }}>
              <input type="checkbox" checked={tools} onChange={(e) => setTools(e.target.checked)} /> show every agent tool call
              <span className="grow" />
              <span>Click a phase above to see only its logs.</span>
            </label>
          )}
          <ActivityLog events={events} showTools={tools} phase={phase} runId={detail.runId} />
        </>
      ) : null}
      {tab === "status" ? <StatusTab reports={reports} running={detail.running} /> : null}
      {tab === "plan" ? <PlanTab detail={detail} /> : null}
      {tab === "review" ? <ReviewTab detail={detail} /> : null}
      {tab === "changes" ? (diff === undefined ? <div className="muted">Loading…</div> : <DiffView text={diff} />) : null}
      {tab === "questions" ? <QuestionsTab detail={detail} after={after} /> : null}
      {tab === "instructions" ? <InstructionsTab detail={detail} /> : null}
      <InstructionsComposer detail={detail} after={after} />
    </div>
  );
}

type Report = NonNullable<RunDetail["reports"]>[number];
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Reports from the run's saved file plus any that arrived live on the event stream, oldest first. */
function useReports(detail: RunDetail, events: StreamEvent[]): Report[] {
  return useMemo(() => {
    const byTime = new Map<string, Report>();
    for (const r of detail.reports ?? []) byTime.set(r.at, r);
    for (const e of events) if (e.type === "report" && e.report) byTime.set((e.report as Report).at, e.report as Report);
    return [...byTime.values()].sort((a, b) => a.at.localeCompare(b.at));
  }, [detail.reports, events]);
}

function StatusTab({ reports, running }: { reports: Report[]; running: boolean }) {
  if (!reports.length) {
    return <div className="muted">{running ? "The first status report arrives a few minutes into the run (FACTORY_REPORT_EVERY_MIN)." : "This run has no status reports."}</div>;
  }
  const [latest, ...older] = [...reports].reverse();
  return (
    <div>
      <div className="row hint" style={{ marginBottom: 8 }}>
        <span className="grow">{latest!.final ? "Final report" : "Latest report"} · {new Date(latest!.at).toLocaleString()}</span>
        <button className="btn" onClick={() => void navigator.clipboard?.writeText(latest!.text)}>Copy</button>
      </div>
      <pre className="status-report">{latest!.text}</pre>
      {older.length ? (
        <details style={{ marginTop: 12 }}>
          <summary className="hint">Earlier reports ({older.length})</summary>
          {older.map((r) => <pre key={r.at} className="status-report older">{r.text}</pre>)}
        </details>
      ) : null}
    </div>
  );
}

function PlanTab({ detail }: { detail: RunDetail }) {
  const b = detail.brief;
  if (!b) return <div className="muted">The task brief appears after triage.</div>;
  return (
    <div className="accordion">
      <Section title="Task" open>
        <div style={{ whiteSpace: "pre-wrap" }}>{detail.task}</div>
      </Section>
      <Section title="Requirements" open>
        <ul className="bullets">
          {b.requirements.map((r) => (
            <li key={r.id}><span className="mono hint">{r.id}</span> {r.text} <span className="hint">· {r.source}</span></li>
          ))}
        </ul>
      </Section>
      {b.assumptions.length ? (
        <Section title="Assumptions">
          <ul className="bullets">
            {b.assumptions.map((a) => (
              <li key={a.id}><span className="mono hint">{a.id}</span> {a.text} <span className={`pill ${a.impact === "high" ? "warn" : ""}`}>{a.impact} impact</span></li>
            ))}
          </ul>
        </Section>
      ) : null}
      {detail.plan ? (
        <Section title="Plan">
          <h4>Approach</h4>
          <p className="approach">{detail.plan.approach}</p>
          <h4>Units</h4>
          <table className="list">
            <thead><tr><th>Unit</th><th>What</th><th>Files</th><th>Result</th></tr></thead>
            <tbody>
              {detail.plan.units.map((u) => {
                const o = detail.units?.find((x) => x.unitId === u.id);
                return (
                  <tr key={u.id}>
                    <td className="mono">{u.id}</td>
                    <td><b>{u.title}</b><div className="hint">{u.intent}</div></td>
                    <td className="mono" style={{ fontSize: 12 }}>{[...u.targetFiles, ...u.newFiles].join(", ")}</td>
                    <td>{o ? <span className={`pill ${o.status === "done" ? "ok" : o.status === "failed" ? "bad" : ""}`}>{o.status} · {o.attempts} attempt{o.attempts === 1 ? "" : "s"}</span> : <span className="hint">pending</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Section>
      ) : null}
      {detail.checks?.length ? (
        <Section title="Checks">
          <h4>Compared with the baseline</h4>
          <div className="row">{detail.checks.map((c) => <span key={c.kind} className={`pill ${c.verdict === "ok" || c.verdict === "fixed" ? "ok" : c.verdict === "still_failing" ? "warn" : "bad"}`}>{c.kind}: {c.verdict.replace("_", " ")}</span>)}</div>
        </Section>
      ) : null}
    </div>
  );
}

/** One collapsible part of the Brief & plan tab: a short heading, details below when expanded. */
function Section({ title, open, children }: { title: string; open?: boolean; children: React.ReactNode }) {
  return (
    <details className="acc-section" open={open}>
      <summary>{title}</summary>
      <div className="acc-body">{children}</div>
    </details>
  );
}

function ReviewTab({ detail }: { detail: RunDetail }) {
  if (!detail.review) return <div className="muted">{detail.running ? "Review runs after implementation." : "This run was not reviewed."}</div>;
  const r = detail.review;
  return (
    <div>
      <p style={{ marginTop: 0 }}>
        {r.rounds} review round{r.rounds === 1 ? "" : "s"} · {r.resolved} finding{r.resolved === 1 ? "" : "s"} fixed · {r.remaining.length} open · {r.notes.length} minor
      </p>
      {[...r.remaining, ...r.notes].map((f, i) => (
        <div key={i} className={`finding ${f.severity}`}>
          <b>[{f.severity}/{f.concern}]</b> {f.file ? <span className="mono">{f.file}{f.line ? `:${f.line}` : ""} </span> : null}{f.problem}
        </div>
      ))}
      {!r.remaining.length && !r.notes.length ? <div className="muted">Reviewers found no problems.</div> : null}
    </div>
  );
}
