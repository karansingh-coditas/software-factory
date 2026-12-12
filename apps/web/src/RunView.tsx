import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  CodeBlock,
  Field,
  FieldLabel,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  Kbd,
  Label,
  PageState,
  RadioGroup,
  RadioGroupItem,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@coditas-ai/sunset-ui";
import {
  CheckCircleIcon,
  ClipboardTextIcon,
  GitCommitIcon,
  MinusCircleIcon,
  ProhibitIcon,
  QuestionIcon,
  RocketLaunchIcon,
  StopCircleIcon,
  WarningIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { api, streamRun, type RunDetail, type StreamEvent } from "./api.ts";
import { ActivityLog, DiffView, ErrorAlert, StatusPill, Timeline, stageLabel, useConfirm } from "./components.tsx";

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
  const [confirm, confirmDialog] = useConfirm();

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

  if (error && !detail) return <div className="page"><ErrorAlert>{error}</ErrorAlert></div>;
  if (!detail) return <div className="page"><PageState state="loading" title="Loading the run…" /></div>;

  const after = async (p: Promise<unknown>) => {
    await p;
    await refresh();
    onChanged();
  };

  const remove = async () => {
    if (!(await confirm({ title: "Delete this run permanently?", description: "Its workspace, diff, logs and commit plan are removed from disk. This cannot be undone.", action: "Delete", destructive: true }))) return;
    // Leave the page first so nothing keeps showing (or polling) the run while it is removed.
    location.hash = "/new";
    try {
      await api.deleteRun(runId);
    } catch (e) {
      toast.error("Could not delete the run", { description: (e as Error).message });
    }
    onChanged();
  };

  return (
    <div className="page">
      <Card>
        <CardHeader>
          <div className="run-head">
            <div className="grow">
              <CardTitle level={1}>{runTitle(detail)}</CardTitle>
              <CardDescription>{detail.summary ?? detail.task.split("\n")[0]}</CardDescription>
            </div>
            <StatusPill status={detail.status} stage={detail.stage} />
          </div>
        </CardHeader>
        <CardContent>
          <div className="facts">
            <span>Repo <b className="mono">{detail.source}</b></span>
            {detail.branch ? <span>Branch <b className="mono">{detail.branch}</b>{detail.baseBranch ? <> from <b className="mono">{detail.baseBranch}</b></> : null}</span> : null}
            {detail.tier ? (
              detail.tierInfo?.description ? (
                <Tooltip>
                  <TooltipTrigger merge>
                    <span className="tier">Tier <b>{detail.tierInfo?.label ?? detail.tier}</b></span>
                  </TooltipTrigger>
                  <TooltipContent>{detail.tierInfo.description}</TooltipContent>
                </Tooltip>
              ) : (
                <span>Tier <b>{detail.tierInfo?.label ?? detail.tier}</b></span>
              )
            ) : null}
            {detail.usage ? <span><b>{detail.usage.agentCalls}</b> agent calls · <b>{formatTokens(detail.usage.inputTokens + detail.usage.outputTokens)}</b> tokens</span> : null}
            {detail.durationMs ? <span><b>{Math.round(detail.durationMs / 1000)}s</b></span> : null}
            {detail.parentRunId ? <span>Follows <a href={`#/runs/${detail.parentRunId}`}>{detail.parentRunId}</a></span> : null}
            <span className="mono">{detail.runId}</span>
          </div>
          <div className="timeline-wrap">
            <Timeline events={events} finished={!detail.running && streamDone} selected={phase} onSelect={setPhase} />
          </div>
        </CardContent>
        {detail.actions.cancel || detail.actions.archive ? (
          <CardFooter>
            <div className="footer-actions">
              {detail.actions.cancel ? (
                <div className="row">
                  <Button variant="outline-destructive" size="small" onClick={() => void after(api.cancel(runId))}>Cancel run</Button>
                  <span className="hint">Stops at the next stage boundary; nothing is committed.</span>
                </div>
              ) : null}
              {detail.actions.archive ? (
                <div className="row">
                  <Button variant="secondary" size="small" onClick={() => void after(api.archive(runId))}>Archive</Button>
                  <span className="hint">Hides the run from the list. Nothing is deleted; you can restore it from the archive.</span>
                </div>
              ) : null}
            </div>
          </CardFooter>
        ) : null}
      </Card>

      <Details detail={detail} events={events} phase={phase} onClearPhase={() => setPhase(undefined)} after={after} />

      {detail.archived ? (
        <Alert>
          <AlertTitle>Archived</AlertTitle>
          <AlertDescription>
            {new Date(detail.archived.archivedAt).toLocaleString()} by {detail.archived.archivedBy}. Its data is kept.
          </AlertDescription>
          <AlertAction>
            <div className="row">
              <Button variant="secondary" size="small" onClick={() => void after(api.unarchive(runId))}>Restore to runs</Button>
              {detail.actions.delete ? <Button variant="outline-destructive" size="small" onClick={() => void remove()}>Delete permanently</Button> : null}
            </div>
          </AlertAction>
        </Alert>
      ) : null}
      {error ? <ErrorAlert>{error}</ErrorAlert> : null}

      <Decision detail={detail} onNavigate={onNavigate} after={after} />
      {confirmDialog}
    </div>
  );
}

// ── Question options (shared by blocking and non-blocking questions) ────────

type Option = { id: string; label: string; tradeoffs: string };

/** The options of one question as radio choices, plus "Something else" with its own answer box. */
function OptionChoices({ name, options, value, onChange, custom, onCustom, recommendedId, recommendedLabel }: {
  name: string;
  options: Option[];
  value: string;
  onChange: (v: string) => void;
  custom: string;
  onCustom: (v: string) => void;
  recommendedId?: string | undefined;
  recommendedLabel: string;
}) {
  return (
    <RadioGroup value={value} onValueChange={onChange}>
      {options.map((o) => (
        <div className="option" key={o.id}>
          <RadioGroupItem value={o.id} id={`${name}-${o.id}`} />
          <div className="grow">
            <Label htmlFor={`${name}-${o.id}`}>
              {o.label}
              {o.id === recommendedId ? <span className="badge-gap"><Badge variant="violet">{recommendedLabel}</Badge></span> : null}
            </Label>
            <div className="hint">{o.tradeoffs}</div>
          </div>
        </div>
      ))}
      <div className="option">
        <RadioGroupItem value="__custom" id={`${name}-__custom`} />
        <div className="grow">
          <Label htmlFor={`${name}-__custom`}>Something else</Label>
          {value === "__custom" ? (
            <div className="option-custom">
              <Textarea value={custom} onChange={(e) => onCustom(e.target.value)} placeholder="Your answer" aria-label="Your answer" />
            </div>
          ) : null}
        </div>
      </div>
    </RadioGroup>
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
    <div className="stack">
      {open.length && detail.actions.answerQuestions ? (
        <p className="hint">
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
    <Card variant="outline" size="sm">
      <CardHeader>
        <div className="question-head">
          <span className="mono hint">{q.id}</span>
          <b className="grow">{q.question}</b>
          <Tooltip>
            <TooltipTrigger merge>
              <span><Badge variant="outline">{q.kind === "knowledge_gap" ? "knowledge gap" : "crucial assumption"}</Badge></span>
            </TooltipTrigger>
            <TooltipContent>{q.kind === "knowledge_gap" ? "The agent lacked knowledge it could not look up" : "Getting this wrong would change what gets built"}</TooltipContent>
          </Tooltip>
        </div>
        <CardDescription>
          <span className="pre-wrap">{q.context}</span> <span className="mono">({q.role})</span>
        </CardDescription>
      </CardHeader>
      <CardContent>
        {canAnswer ? (
          <div className="stack">
            <OptionChoices
              name={`${detail.runId}-${q.id}`}
              options={q.options}
              value={choice ?? ""}
              onChange={setChoice}
              custom={custom}
              onCustom={setCustom}
              recommendedId={q.recommendedOptionId}
              recommendedLabel="going with this"
            />
            {error ? <ErrorAlert>{error}</ErrorAlert> : null}
            <div>
              <Button
                size="small"
                loading={busy}
                disabled={choice === "__custom" && !custom.trim()}
                onClick={() => void run(() => after(api.answerQuestion(detail.runId, q.id, choice === "__custom" ? { text: custom } : { optionId: choice! })))}
              >
                {choice === q.recommendedOptionId ? "Confirm" : "Answer"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="hint">{outcome}</div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Mid-run change requests ─────────────────────────────────────────────────

const CHANGE_STATUS: Record<string, { label: string; variant: "secondary" | "info" | "success"; hint: string }> = {
  queued: { label: "queued", variant: "secondary", hint: "Waiting for the next step that can take it" },
  delivered: { label: "delivered", variant: "info", hint: "An agent has taken it into account; the plan is updated at the next checkpoint" },
  applied: { label: "applied", variant: "success", hint: "Requirements and remaining plan now include it" },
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
      <Field>
        <FieldLabel htmlFor={`instructions-${detail.runId}`}>Send additional instructions</FieldLabel>
        <Textarea
          id={`instructions-${detail.runId}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Tell the factory what else to do, change, or consider…"
          rows={1}
          maxHeight={200}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (ready) send("steer");
            }
          }}
        />
      </Field>
      {error ? <ErrorAlert>{error}</ErrorAlert> : null}
      <div className="composer-foot">
        <span className="hint" title="Shift+Enter for a new line"><Kbd>Enter</Kbd> to send</span>
        <Tooltip>
          <TooltipTrigger merge>
            <Button variant="secondary" size="small" disabled={!ready} onClick={() => send("interrupt")}>Interrupt &amp; apply now</Button>
          </TooltipTrigger>
          <TooltipContent>Stop the current step and restart it with your instructions</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger merge>
            <Button size="small" disabled={!ready} onClick={() => send("steer")}>Send</Button>
          </TooltipTrigger>
          <TooltipContent>The running agent sees it after its current step (Enter)</TooltipContent>
        </Tooltip>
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
    <ItemGroup>
      {changes.map((c) => {
        const st = CHANGE_STATUS[c.status] ?? CHANGE_STATUS.queued!;
        return (
          <Item key={c.id} variant="outline" size="sm">
            <ItemContent>
              <ItemTitle><span className="mono">{c.id}</span></ItemTitle>
              <ItemDescription lines="all">
                <span className="pre-wrap">{c.text}</span>
                <br />
                {new Date(c.at).toLocaleTimeString()}
                {c.mode === "interrupt" ? " · interrupt" : ""}
                {c.seenBy.length ? ` · seen by ${c.seenBy.join(", ")}` : ""}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Tooltip>
                <TooltipTrigger merge>
                  <span><Badge variant={st.variant}>{st.label}</Badge></span>
                </TooltipTrigger>
                <TooltipContent>{st.hint}</TooltipContent>
              </Tooltip>
            </ItemActions>
          </Item>
        );
      })}
    </ItemGroup>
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
  if (detail.actions.retry) return <RetryCard detail={detail} onNavigate={onNavigate} neutral={detail.status === "cancelled" || detail.status === "no_changes"} />;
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
    <Card tone="warning" attention>
      <CardHeader>
        <CardTitle icon={<QuestionIcon weight="duotone" />}>The factory needs your input</CardTitle>
        <CardDescription>Your answers start a follow-up run with the same task.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="stack">
          {questions.map((q) => (
            <Card variant="outline" size="sm" key={q.id}>
              <CardHeader>
                <b>{q.question}{q.blocking ? "" : <span className="hint"> (optional)</span>}</b>
                <CardDescription><span className="pre-wrap">{q.context}</span></CardDescription>
              </CardHeader>
              <CardContent>
                <OptionChoices
                  name={q.id}
                  options={q.options}
                  value={answers[q.id] ?? ""}
                  onChange={(v) => setAnswers({ ...answers, [q.id]: v })}
                  custom={custom[q.id] ?? ""}
                  onCustom={(v) => setCustom({ ...custom, [q.id]: v })}
                  recommendedId={q.recommendedOptionId}
                  recommendedLabel="recommended"
                />
              </CardContent>
            </Card>
          ))}
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        </div>
      </CardContent>
      <CardFooter>
        <Button loading={busy} disabled={!complete} onClick={() => void run(async () => onNavigate((await api.answer(detail.runId, final)).runId))}>
          Continue with these answers
        </Button>
      </CardFooter>
    </Card>
  );
}

type Finding = NonNullable<RunDetail["findings"]>[number];

function FindingRow({ f, suggested }: { f: Finding; suggested?: boolean }) {
  return (
    <div className={`finding ${f.severity}`}>
      <b>[{f.severity}/{f.concern}]</b> {f.file ? <span className="mono">{f.file}{f.line ? `:${f.line}` : ""} </span> : null}
      {f.problem}
      {suggested ? <div className="hint">Suggested: {f.suggestedFix}</div> : null}
    </div>
  );
}

function EscalationCard({ detail, onNavigate, after }: { detail: RunDetail; onNavigate: Navigate; after: (p: Promise<unknown>) => Promise<void> }) {
  const { busy, error, run } = useAction();
  const blocking = (detail.findings ?? []).filter((f) => f.severity === "blocking" || f.severity === "major");
  return (
    <Card tone="warning" attention>
      <CardHeader>
        <CardTitle icon={<WarningIcon weight="duotone" />}>Escalated: a human decision is needed</CardTitle>
        {detail.error ? <CardDescription>{detail.error}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        <div className="stack">
          {blocking.length ? (
            <div>
              <h4 className="section-label">Open findings</h4>
              {blocking.map((f, i) => <FindingRow key={i} f={f} suggested />)}
            </div>
          ) : null}
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
          {detail.actions.accept ? (
            <div className="row">
              <Button loading={busy} onClick={() => void run(() => after(api.accept(detail.runId)))}>Accept the change as-is</Button>
              <span className="hint">The findings stay recorded in the commit message. You still review and approve the commits next.</span>
            </div>
          ) : null}
          <RetryForm detail={detail} onNavigate={onNavigate} />
        </div>
      </CardContent>
    </Card>
  );
}

function RetryCard({ detail, onNavigate, neutral }: { detail: RunDetail; onNavigate: Navigate; neutral: boolean }) {
  const titles: Record<string, string> = {
    failed: "The run failed",
    validation_failed: "Checks kept failing",
    no_changes: "No changes were made",
    cancelled: "Cancelled",
    blocked_by_hygiene: "Blocked: the change looked like it contained a secret",
  };
  const icons: Record<string, React.ReactNode> = {
    no_changes: <MinusCircleIcon weight="duotone" />,
    cancelled: <StopCircleIcon weight="duotone" />,
    blocked_by_hygiene: <ProhibitIcon weight="duotone" />,
  };
  return (
    <Card tone={neutral ? "info" : "destructive"} attention={!neutral}>
      <CardHeader>
        <CardTitle icon={icons[detail.status] ?? <XCircleIcon weight="duotone" />}>{titles[detail.status] ?? detail.status}</CardTitle>
        {detail.error ? <CardDescription>{detail.error}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        <RetryForm detail={detail} onNavigate={onNavigate} />
      </CardContent>
    </Card>
  );
}

function RetryForm({ detail, onNavigate }: { detail: RunDetail; onNavigate: Navigate }) {
  const [guidance, setGuidance] = useState("");
  const { busy, error, run } = useAction();
  return (
    <div className="stack">
      <Field>
        <FieldLabel htmlFor={`retry-${detail.runId}`}>Retry with guidance</FieldLabel>
        <Textarea id={`retry-${detail.runId}`} value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="e.g. The limit lives in orderService.placeOrder; check quantities before reserving stock." />
      </Field>
      {error ? <ErrorAlert>{error}</ErrorAlert> : null}
      <div>
        <Button variant="secondary" loading={busy} disabled={!guidance.trim()} onClick={() => void run(async () => onNavigate((await api.retry(detail.runId, guidance)).runId))}>
          Start a new run with this guidance
        </Button>
      </div>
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
    <Card tone="info" attention>
      <CardHeader>
        <CardTitle icon={<GitCommitIcon weight="duotone" />}>Review the commits, then approve</CardTitle>
        <CardDescription>
          Checks pass and review is complete. Nothing is committed until you approve; nothing is pushed until you confirm the push.
          {detail.escalation?.acceptedBy ? ` Escalation accepted by ${detail.escalation.acceptedBy}.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="stack">
          <BaselineWarning detail={detail} />
          {plan.commits.map((c, i) => (
            <Card variant="outline" size="sm" key={c.id}>
              <CardContent>
                <div className="stack">
                  <div className="row">
                    <b>{c.id}</b>
                    <span className="hint">units {c.unitIds.join(", ")} · +{c.insertions}/-{c.deletions}</span>
                    <span className="grow" />
                    {i < plan.commits.length - 1 ? (
                      <Tooltip>
                        <TooltipTrigger merge>
                          <Button variant="secondary" size="small" disabled={busy} onClick={() => void run(async () => { if (dirty) await save(); await after(api.mergeCommit(detail.runId, c.id)); })}>
                            Merge into next
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Combine this commit with the next one</TooltipContent>
                      </Tooltip>
                    ) : null}
                  </div>
                  <Input value={drafts[i]?.subject ?? ""} aria-label={`${c.id} subject`} onChange={(e) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, subject: e.target.value } : d)))} />
                  <Textarea value={drafts[i]?.body ?? ""} aria-label={`${c.id} body`} onChange={(e) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, body: e.target.value } : d)))} />
                  <div className="files">{c.files.join("  ·  ")}</div>
                </div>
              </CardContent>
            </Card>
          ))}
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        </div>
      </CardContent>
      <CardFooter>
        <div className="row">
          <Button variant="secondary" disabled={busy || !dirty} onClick={() => void run(() => after(save()))}>Save messages</Button>
          <Button loading={busy} disabled={drafts.some((d) => !d.subject.trim())} onClick={() => void run(async () => { if (dirty) await save(); await after(api.approve(detail.runId)); })}>
            Approve &amp; create {plan.commits.length} commit{plan.commits.length === 1 ? "" : "s"}
          </Button>
        </div>
      </CardFooter>
    </Card>
  );
}

/** Checks that failed before the change could not validate it: make that impossible to miss. */
function BaselineWarning({ detail }: { detail: RunDetail }) {
  if (!detail.baselineFailures?.length) return null;
  return (
    <Alert variant="destructive">
      <AlertTitle>Not fully validated</AlertTitle>
      <AlertDescription>
        {detail.baselineFailures.join(", ")} already failed before any change, so a regression there would go unnoticed.
        Check the run's <span className="mono">logs/baseline-*.log</span> (often missing dependencies or services such as a database), and review the change carefully.
      </AlertDescription>
    </Alert>
  );
}

function CommitList({ detail }: { detail: RunDetail }) {
  if (!detail.commits?.length) return null;
  return (
    <Table density="compact">
      <TableBody>
        {detail.commits.map((c) => (
          <TableRow key={c.sha}>
            <TableCell width={90}><span className="mono">{c.sha.slice(0, 8)}</span></TableCell>
            <TableCell wrap>{c.subject}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function PushCard({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [target, setTarget] = useState<"branch" | "base">("branch");
  const [typed, setTyped] = useState("");
  const { busy, error, run } = useAction();
  const base = detail.pushBase;
  // The confirmation is the name of the branch that will change on the remote.
  const expected = target === "base" ? (base ?? "") : (detail.branch ?? "");
  const choose = (v: string) => {
    setTarget(v === "base" ? "base" : "branch");
    setTyped("");
  };
  return (
    <Card tone="success" attention>
      <CardHeader>
        <CardTitle icon={<CheckCircleIcon weight="duotone" />}>Committed. Push when ready</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="stack">
          <BaselineWarning detail={detail} />
          <CommitList detail={detail} />
          <RadioGroup value={target} onValueChange={choose}>
            <div className="option">
              <RadioGroupItem value="branch" id={`push-branch-${detail.runId}`} />
              <div className="grow">
                <Label htmlFor={`push-branch-${detail.runId}`}>
                  Push the factory branch <span className="mono">{detail.branch}</span>
                </Label>
                <div className="hint">Only that branch goes to the remote; open a pull request from it afterwards. {base ? <span className="mono">{base}</span> : "Your default branch"} is not touched.</div>
              </div>
            </div>
            {base ? (
              <div className="option">
                <RadioGroupItem value="base" id={`push-base-${detail.runId}`} />
                <div className="grow">
                  <Label htmlFor={`push-base-${detail.runId}`}>
                    Merge into <span className="mono">{base}</span> and push it
                  </Label>
                  <div className="hint">
                    If <span className="mono">{base}</span> has not changed on the remote since the run started, it simply moves to these commits. If it has, a
                    merge commit joins them, but only when git can merge without conflicts; that merged result is not re-tested. The factory branch is not pushed.
                  </div>
                </div>
              </div>
            ) : null}
          </RadioGroup>
          <p className="hint">
            Pushes to <span className="mono">{detail.remoteUrl}</span>, never with force.
          </p>
          <Field>
            <FieldLabel htmlFor={`push-${detail.runId}`}>
              Type <span className="mono">{expected}</span> to confirm
            </FieldLabel>
            <Input id={`push-${detail.runId}`} mono value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={expected} spellCheck={false} />
          </Field>
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        </div>
      </CardContent>
      <CardFooter>
        <Button loading={busy} disabled={!expected || typed !== expected} onClick={() => void run(() => after(api.push(detail.runId, typed, target)))}>
          {target === "base" ? `Merge into ${base} and push` : "Push branch"}
        </Button>
      </CardFooter>
    </Card>
  );
}

function PushedCard({ detail, after }: { detail: RunDetail; after: (p: Promise<unknown>) => Promise<void> }) {
  const [draft, setDraft] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <Card tone="success">
      <CardHeader>
        <CardTitle icon={<RocketLaunchIcon weight="duotone" />}>{detail.pushedTo?.target === "base" ? `Merged into ${detail.pushedTo.branch}` : "Pushed"}</CardTitle>
        <CardDescription>
          {detail.pushedTo?.target === "base" ? (
            <>
              The commits landed on <span className="mono">{detail.pushedTo.branch}</span>
              {detail.pushedTo.merged ? " through a merge commit (it had changed since the run started)" : ""}, pushed to{" "}
              <span className="mono">{detail.remoteUrl}</span>
            </>
          ) : (
            <>
              <span className="mono">{detail.branch}</span> was pushed to <span className="mono">{detail.remoteUrl}</span>
            </>
          )}
          {detail.pushedAt ? ` at ${new Date(detail.pushedAt).toLocaleString()}` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="stack">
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
              {error ? <ErrorAlert>{error}</ErrorAlert> : null}
              <div className="row">
                <Button loading={busy} onClick={() => void run(() => after(api.pullRequest(detail.runId, draft)))}>Open pull request</Button>
                <span className="check-row">
                  <Checkbox id={`draft-${detail.runId}`} checked={draft} onCheckedChange={(v) => setDraft(v === true)} />
                  <Label htmlFor={`draft-${detail.runId}`}>as draft</Label>
                </span>
              </div>
            </>
          ) : detail.pushedTo?.target === "base" ? null : (
            <p className="hint">Open a pull request from it in your Git host.</p>
          )}
        </div>
      </CardContent>
    </Card>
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
  const openQuestions = detail.actions.answerQuestions ? (detail.askedQuestions ?? []).filter((q) => q.status === "open").length : 0;
  const tabs: { id: string; label: React.ReactNode; count?: number | undefined; title?: string | undefined }[] = [
    { id: "activity", label: "Activity" },
    { id: "plan", label: "Brief & plan" },
    { id: "review", label: "Review", count: detail.findings?.length || undefined },
    { id: "changes", label: "Changes" },
    {
      id: "questions",
      label: (
        <>
          Questions{openQuestions ? <span className="badge-gap"><Badge variant="warning">{openQuestions} open</Badge></span> : null}
        </>
      ),
      count: detail.askedQuestions?.length || undefined,
    },
    { id: "instructions", label: "Instructions", count: detail.changes?.length || undefined },
    {
      id: "status",
      label: (
        <span className="status-tab">
          <ClipboardTextIcon weight="duotone" /> Status{latest ? <Badge variant="secondary">{timeOf(latest.at)}</Badge> : null}
        </span>
      ),
      title: latest ? `Latest status report: ${timeOf(latest.at)}` : undefined,
    },
  ];
  return (
    <Card>
      <CardContent>
        <Tabs value={tab} onValueChange={(v) => { if (!empty[v]) setTab(v); }}>
          <TabsList variant="line">
            {tabs.map((t) => {
              const reason = empty[t.id];
              const trigger = (
                <TabsTrigger value={t.id} count={t.count} disabled={!!reason}>
                  {t.label}
                </TabsTrigger>
              );
              const tip = reason ?? t.title;
              return tip ? (
                <Tooltip key={t.id}>
                  <TooltipTrigger merge>
                    <span className="tab-tip">{trigger}</span>
                  </TooltipTrigger>
                  <TooltipContent>{tip}</TooltipContent>
                </Tooltip>
              ) : (
                <span key={t.id} className="tab-tip">{trigger}</span>
              );
            })}
          </TabsList>
        </Tabs>
        <div className="tab-body">
          {tab === "activity" ? (
            <>
              {phase ? (
                <div className="row hint log-bar">
                  <span className="grow">
                    Showing only <b>{stageLabel(phase)}</b>, in detail: agent messages, cut-off replies, failed tool calls, and each check's output.
                  </span>
                  <Button variant="secondary" size="small" onClick={onClearPhase}>Show all phases</Button>
                </div>
              ) : (
                <div className="row hint log-bar">
                  <span className="check-row">
                    <Checkbox id={`tools-${detail.runId}`} checked={tools} onCheckedChange={(v) => setTools(v === true)} />
                    <Label htmlFor={`tools-${detail.runId}`}>show every agent tool call</Label>
                  </span>
                  <span className="grow" />
                  <span>Click a phase above to see only its logs.</span>
                </div>
              )}
              <ActivityLog events={events} showTools={tools} phase={phase} runId={detail.runId} />
            </>
          ) : null}
          {tab === "status" ? <StatusTab reports={reports} running={detail.running} /> : null}
          {tab === "plan" ? <PlanTab detail={detail} /> : null}
          {tab === "review" ? <ReviewTab detail={detail} /> : null}
          {tab === "changes" ? (diff === undefined ? <PageState state="loading" compact /> : <DiffView text={diff} />) : null}
          {tab === "questions" ? <QuestionsTab detail={detail} after={after} /> : null}
          {tab === "instructions" ? <InstructionsTab detail={detail} /> : null}
          <InstructionsComposer detail={detail} after={after} />
        </div>
      </CardContent>
    </Card>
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

/** Green: the factory floor received this report's heartbeat; red: it did not; grey: still sending. */
function HeartbeatDot({ report }: { report: Report }) {
  const hb = report.heartbeat;
  const label = !hb ? "Heartbeat sending…" : hb.ok ? `Heartbeat sent ${new Date(hb.at).toLocaleTimeString()}` : `Heartbeat failed: ${hb.error ?? "unknown error"}`;
  return (
    <Tooltip>
      <TooltipTrigger merge>
        <span className={`hb-dot ${!hb ? "pending" : hb.ok ? "ok" : "bad"}`} role="img" aria-label={label} tabIndex={0} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** A report with its heartbeat status; the dot appears only when heartbeats are configured. */
function ReportBlock({ report, heartbeats }: { report: Report; heartbeats: boolean }) {
  return (
    <div className="report-block">
      {heartbeats ? <HeartbeatDot report={report} /> : null}
      <CodeBlock>{report.text}</CodeBlock>
    </div>
  );
}

function StatusTab({ reports, running }: { reports: Report[]; running: boolean }) {
  if (!reports.length) {
    return <div className="muted">{running ? "The first status report arrives a few minutes into the run (FACTORY_REPORT_EVERY_MIN)." : "This run has no status reports."}</div>;
  }
  const [latest, ...older] = [...reports].reverse();
  // Heartbeats are on when any report has (or is waiting for) one: reports written before the result arrives have none yet.
  const heartbeats = reports.some((r) => r.heartbeat);
  const sent = reports.filter((r) => r.heartbeat?.ok).length;
  return (
    <div className="stack">
      <div className="row hint">
        <span className="grow">
          {latest!.final ? "Final report" : "Latest report"} · {new Date(latest!.at).toLocaleString()}
          {heartbeats ? ` · heartbeats sent: ${sent} of ${reports.length}` : ""}
        </span>
        <Button
          variant="secondary"
          size="small"
          onClick={() => {
            void navigator.clipboard?.writeText(latest!.text).then(() => toast.success("Report copied"));
          }}
        >
          Copy
        </Button>
      </div>
      <ReportBlock report={latest!} heartbeats={heartbeats} />
      {older.length ? (
        <Accordion type="single" collapsible>
          <AccordionItem value="older">
            <AccordionTrigger>Earlier reports ({older.length})</AccordionTrigger>
            <AccordionContent>
              <div className="stack">
                {older.map((r) => <ReportBlock key={r.at} report={r} heartbeats={heartbeats} />)}
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
    </div>
  );
}

function PlanTab({ detail }: { detail: RunDetail }) {
  const b = detail.brief;
  if (!b) return <div className="muted">The task brief appears after triage.</div>;
  return (
    <Accordion type="multiple" defaultValue={["task", "requirements"]}>
      <AccordionItem value="task">
        <AccordionTrigger>Task</AccordionTrigger>
        <AccordionContent>
          <div className="pre-wrap">{detail.task}</div>
        </AccordionContent>
      </AccordionItem>
      <AccordionItem value="requirements">
        <AccordionTrigger>Requirements</AccordionTrigger>
        <AccordionContent>
          <ul className="bullets">
            {b.requirements.map((r) => (
              <li key={r.id}><span className="mono hint">{r.id}</span> {r.text} <span className="hint">· {r.source}</span></li>
            ))}
          </ul>
        </AccordionContent>
      </AccordionItem>
      {b.assumptions.length ? (
        <AccordionItem value="assumptions">
          <AccordionTrigger>Assumptions</AccordionTrigger>
          <AccordionContent>
            <ul className="bullets">
              {b.assumptions.map((a) => (
                <li key={a.id}>
                  <span className="mono hint">{a.id}</span> {a.text} <Badge variant={a.impact === "high" ? "warning" : "secondary"}>{a.impact} impact</Badge>
                </li>
              ))}
            </ul>
          </AccordionContent>
        </AccordionItem>
      ) : null}
      {detail.plan ? (
        <AccordionItem value="plan">
          <AccordionTrigger>Plan</AccordionTrigger>
          <AccordionContent>
            <h4 className="section-label">Approach</h4>
            <p className="approach">{detail.plan.approach}</p>
            <h4 className="section-label">Units</h4>
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Unit</TableHead>
                  <TableHead>What</TableHead>
                  <TableHead>Files</TableHead>
                  <TableHead>Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.plan.units.map((u) => {
                  const o = detail.units?.find((x) => x.unitId === u.id);
                  return (
                    <TableRow key={u.id} verticalAlign="top">
                      <TableCell><span className="mono">{u.id}</span></TableCell>
                      <TableCell wrap><b>{u.title}</b><div className="hint">{u.intent}</div></TableCell>
                      <TableCell wrap><span className="mono small">{[...u.targetFiles, ...u.newFiles].join(", ")}</span></TableCell>
                      <TableCell>
                        {o ? (
                          <Badge variant={o.status === "done" ? "success" : o.status === "failed" ? "destructive" : "secondary"}>
                            {o.status} · {o.attempts} attempt{o.attempts === 1 ? "" : "s"}
                          </Badge>
                        ) : <span className="hint">pending</span>}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </AccordionContent>
        </AccordionItem>
      ) : null}
      {detail.checks?.length ? (
        <AccordionItem value="checks">
          <AccordionTrigger>Checks</AccordionTrigger>
          <AccordionContent>
            <h4 className="section-label">Compared with the baseline</h4>
            <div className="row">
              {detail.checks.map((c) => (
                <Badge key={c.kind} variant={c.verdict === "ok" || c.verdict === "fixed" ? "success" : c.verdict === "still_failing" ? "warning" : "destructive"}>
                  {c.kind}: {c.verdict.replace("_", " ")}
                </Badge>
              ))}
            </div>
          </AccordionContent>
        </AccordionItem>
      ) : null}
    </Accordion>
  );
}

function ReviewTab({ detail }: { detail: RunDetail }) {
  if (!detail.review) return <div className="muted">{detail.running ? "Review runs after implementation." : "This run was not reviewed."}</div>;
  const r = detail.review;
  return (
    <div>
      <p>
        {r.rounds} review round{r.rounds === 1 ? "" : "s"} · {r.resolved} finding{r.resolved === 1 ? "" : "s"} fixed · {r.remaining.length} open · {r.notes.length} minor
      </p>
      {[...r.remaining, ...r.notes].map((f, i) => <FindingRow key={i} f={f} />)}
      {!r.remaining.length && !r.notes.length ? <div className="muted">Reviewers found no problems.</div> : null}
    </div>
  );
}
