import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sidebar,
  SidebarBrand,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarNav,
  SidebarProvider,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  TopBar,
  useSidebar,
} from "@coditas-ai/sunset-ui";
import { ChartBarIcon, FactoryIcon, ListBulletsIcon, PlugsConnectedIcon, PlusIcon } from "@phosphor-icons/react";
import { api, TOKEN, type FactoryStatus, type RepoEnvView, type RunListItem, type ServerInfo, type SourceInfo } from "./api.ts";
import { ErrorAlert, StatusPill, timeAgo, useConfirm } from "./components.tsx";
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
  const [factory, setFactory] = useState<FactoryStatus>();
  const [error, setError] = useState<string>();
  const [sweeping, setSweeping] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  const loadRuns = useCallback(async () => {
    try {
      const [active, arch, status] = await Promise.all([api.runs(false), api.runs(true), api.factoryStatus()]);
      setRuns(active);
      setArchived(arch);
      setFactory(status);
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
  const plural = (n: number) => (n === 1 ? "" : "s");

  const archiveFinished = async () => {
    const n = finished.length;
    if (!(await confirm({ title: `Archive ${n} finished run${plural(n)}?`, description: "Runs waiting for you are kept. Nothing is deleted.", action: "Archive" }))) return;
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
    if (!(await confirm({ title: `Permanently delete ${n} archived run${plural(n)}?`, description: "Their workspaces, diffs and logs are removed from disk. This cannot be undone.", action: "Delete", destructive: true }))) return;
    const doomed = archived;
    // Leave an open run page first, and drop the runs from the list right away.
    if (runId && doomed.some((r) => r.runId === runId)) go("/new");
    setArchived([]);
    setSweeping(true);
    try {
      const results = await Promise.allSettled(doomed.map((r) => api.deleteRun(r.runId)));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length) setError(`${failed.length} run${plural(failed.length)} could not be deleted: ${(failed[0]!.reason as Error).message}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSweeping(false);
      await loadRuns();
    }
  };

  const pageTitle = route === "/metrics" ? "Metrics" : route === "/mcp" ? "MCP servers" : runId ? "Run" : "New run";
  const isHome = !runId && route !== "/metrics" && route !== "/mcp";

  return (
    <SidebarProvider width="300px" enableKeyboardShortcut>
      <Sidebar collapsible="icon">
        <SidebarContent>
          <SidebarHeader>
            <SidebarBrand name="Software Factory" logo={<FactoryIcon weight="duotone" />} href="#/new" themeToggle={false} />
          </SidebarHeader>
          <SidebarNav>
            <SidebarGroup>
              <SidebarGroupContent>
                <SidebarMenu>
                  <RailHomeItem />
                  <SidebarMenuItem>
                    <SidebarMenuButton href="#/new" variant="highlighted" tooltip="New run">
                      <PlusIcon />
                      <span>New run</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton href="#/metrics" isActive={route === "/metrics"} tooltip="Metrics">
                      <ChartBarIcon weight="duotone" />
                      <span>Metrics</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <SidebarMenuItem>
                    <SidebarMenuButton href="#/mcp" isActive={route === "/mcp"} tooltip="MCP servers the agents can use">
                      <PlugsConnectedIcon weight="duotone" />
                      <span>MCP</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  <RunsRailItem count={runs.length} running={runs.filter((r) => r.status === "running").length} />
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
            <WhenExpanded>
            <SidebarGroup>
              <Tabs value={view} onValueChange={(v) => setView(v as "runs" | "archive")}>
                <TabsList>
                  <TabsTrigger value="runs" count={runs.length}>Runs</TabsTrigger>
                  <TabsTrigger value="archive" count={archived.length}>Archive</TabsTrigger>
                </TabsList>
              </Tabs>
              <div className="run-list">
                {!TOKEN ? <ErrorAlert>No session token. Open the UI from the URL printed by <code>factory serve</code>.</ErrorAlert> : null}
                {error ? <ErrorAlert>{error}</ErrorAlert> : null}
                {list.length === 0 && !error ? (
                  <Empty>
                    <EmptyHeader>
                      <EmptyDescription>
                        {view === "runs" ? "No runs yet." : "The archive is empty. Archived runs keep all their data and can be restored, or deleted for good."}
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                ) : null}
                {list.map((r) => (
                  <button key={r.runId} type="button" className={`run-item ${r.runId === runId ? "active" : ""}`} onClick={() => openRun(r.runId)}>
                    <span className="title">{r.summary ?? r.task.split("\n")[0]}</span>
                    <span className="meta">
                      <StatusPill status={r.status} stage={r.stage} />
                      <span>{timeAgo(view === "archive" && r.archived ? r.archived.archivedAt : r.startedAt)}</span>
                    </span>
                  </button>
                ))}
              </div>
            </SidebarGroup>
            </WhenExpanded>
          </SidebarNav>
          <WhenExpanded>
          {view === "runs" && finished.length > 0 ? (
            <SidebarFooter>
              <Button variant="secondary" fullWidth loading={sweeping} onClick={() => void archiveFinished()}>
                {`Archive ${finished.length} finished run${plural(finished.length)}`}
              </Button>
            </SidebarFooter>
          ) : null}
          {view === "archive" && archived.length > 0 ? (
            <SidebarFooter>
              <Button variant="outline-destructive" fullWidth loading={sweeping} onClick={() => void deleteArchived()}>
                {`Delete ${archived.length} archived run${plural(archived.length)}`}
              </Button>
            </SidebarFooter>
          ) : null}
          </WhenExpanded>
        </SidebarContent>
      </Sidebar>
      <SidebarInset>
        <TopBar
          breadcrumb={
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem><BreadcrumbPage>{pageTitle}</BreadcrumbPage></BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          } status={
            <span className="topbar-status">
              {factory && (factory.state === "idle" || isHome) ? <FactoryStatusBadge status={factory} /> : null}
              {info ? <Badge variant="outline">Model {info.provider}/{info.model}</Badge> : null}
            </span>
          } />
        <div className="content">
          {route === "/metrics" ? (
            <Metrics onOpen={openRun} />
          ) : route === "/mcp" ? (
            <McpPage />
          ) : runId ? (
            <RunView key={runId} runId={runId} onNavigate={openRun} onChanged={loadRuns} archivedInList={archived.some((r) => r.runId === runId)} />
          ) : (
            <NewRun onStarted={(id) => { void loadRuns(); openRun(id); }} />
          )}
        </div>
      </SidebarInset>
      {confirmDialog}
    </SidebarProvider>
  );
}

/** Shows its children only while the sidebar is expanded (always in the mobile sheet): the run list has no icon form. */
function WhenExpanded({ children }: { children: React.ReactNode }) {
  const { state, isMobile } = useSidebar();
  return state === "expanded" || isMobile ? <>{children}</> : null;
}

/** On the collapsed icon rail, the app's logo (its name in the header hides there): a link to the home page. */
function RailHomeItem() {
  const { state, isMobile } = useSidebar();
  if (state !== "collapsed" || isMobile) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton href="#/new" tooltip="Software Factory">
        <FactoryIcon weight="duotone" />
        <span>Software Factory</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/**
 * On the collapsed icon rail, the run list's stand-in: a Runs icon with the number of (non-archived) runs, blue
 * while any of them is running. Clicking it opens the sidebar on the list.
 */
function RunsRailItem({ count, running }: { count: number; running: number }) {
  const { state, isMobile, setOpen } = useSidebar();
  if (state !== "collapsed" || isMobile) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={() => setOpen(true)} tooltip={`Runs: ${count}${running ? `, ${running} running` : ""}`}>
        <span className="rail-runs">
          <ListBulletsIcon weight="duotone" size={16} />
          {count ? <span className={`rail-count ${running ? "live" : ""}`}>{count > 99 ? "99+" : count}</span> : null}
        </span>
        <span>Runs</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Where the repository's install/test scripts will run, and the trust box when that is this machine. */
/** The factory's own status (idle or working) with a dot for its last idle heartbeat to the factory floor. */
function FactoryStatusBadge({ status }: { status: FactoryStatus }) {
  const hb = status.lastIdleHeartbeat;
  const dot = !status.heartbeats ? "" : !hb ? "pending" : hb.ok ? "ok" : "bad";
  const label = !status.heartbeats
    ? "Heartbeats are off (set FACTORY_FLOOR_URL and FACTORY_FLOOR_TOKEN)"
    : status.state === "working" ? "Runs send their own heartbeats"
    : !hb ? "Idle heartbeat sending…"
    : hb.ok ? `Idle heartbeat sent ${new Date(hb.at).toLocaleTimeString()}`
    : `Idle heartbeat failed: ${hb.error ?? "unknown error"}`;
  return (
    <Tooltip>
      <TooltipTrigger merge>
        <span tabIndex={0}>
          <Badge variant="outline">
            {dot ? <span className={`hb-dot inline ${dot}`} aria-hidden /> : null}
            {status.state === "idle" ? "Idle · waiting for a project" : status.now}
          </Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function SandboxNotice({ info, remote, trusted, setTrusted }: { info: ServerInfo | undefined; remote: boolean; trusted: boolean; setTrusted: (v: boolean) => void }) {
  if (!info) return null;
  if (info.sandbox === "container") {
    return (
      <Alert variant="success">
        <AlertDescription>The repository's install and test scripts run in an isolated container (no network during checks).</AlertDescription>
      </Alert>
    );
  }
  if (info.sandbox === "refuse") return <ErrorAlert>Container isolation is required (FACTORY_SANDBOX=container) but no Docker/Podman engine was found.</ErrorAlert>;
  return (
    <Alert variant="warning">
      <AlertTitle>Not isolated</AlertTitle>
      <AlertDescription>
        Repository scripts run on this machine as you (hardened environment). Container isolation is off (FACTORY_SANDBOX=host).
        {remote ? (
          <span className="check-row">
            <Checkbox id="trust-repo" checked={trusted} onCheckedChange={(v) => setTrusted(v === true)} />
            <Label htmlFor="trust-repo">I trust this repository to run its scripts on my machine</Label>
            {info.untrustedPolicy === "refuse" && !trusted ? <span className="hint">(required: untrusted remote repositories are refused)</span> : null}
          </span>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The repository's own .env (a clone never has one). Saved once per repository, encrypted; runs write it
 * to the workspace for install/build/test scripts. Agents never see the values.
 */
function RepoEnvField({ repo, env, onChange }: { repo: string; env: RepoEnvView; onChange: (env: RepoEnvView) => void }) {
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const act = async (fn: () => Promise<RepoEnvView>) => {
    setBusy(true);
    setError(undefined);
    try {
      onChange(await fn());
      setEditing(false);
      setContent("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!env.storage) {
    return (
      <Field>
        <FieldLabel>Repository .env</FieldLabel>
        <FieldDescription>
          To give this repository its real .env, set <span className="mono">FACTORY_SECRET_KEY</span> in the factory&apos;s .env (it encrypts saved values). Until then a committed{" "}
          <span className="mono">.env.example</span> is copied to .env.
        </FieldDescription>
      </Field>
    );
  }
  const names = env.saved?.names ?? [];
  return (
    <Field>
      <FieldLabel htmlFor="repo-env">Repository .env</FieldLabel>
      {env.saved && !editing ? (
        <div className="row">
          <span className="grow">
            <Badge variant="success">Saved</Badge> {names.length} variable{names.length === 1 ? "" : "s"}: <span className="mono">{names.slice(0, 6).join(", ")}{names.length > 6 ? ", …" : ""}</span>
          </span>
          <Button variant="secondary" size="small" disabled={busy} onClick={() => setEditing(true)}>Replace</Button>
          <Button variant="secondary" size="small" loading={busy} onClick={() => void act(() => api.removeRepoEnv(repo))}>Remove</Button>
        </div>
      ) : editing ? (
        <>
          <Textarea id="repo-env" rows={6} value={content} onChange={(e) => setContent(e.target.value)} placeholder={"DATABASE_URL=postgres://…\nAPI_KEY=…"} spellCheck={false} autoComplete="off" />
          <div className="row">
            <Button size="small" loading={busy} disabled={!content.trim()} onClick={() => void act(() => api.saveRepoEnv(repo, content))}>Save .env</Button>
            <Button variant="secondary" size="small" disabled={busy} onClick={() => { setEditing(false); setContent(""); setError(undefined); }}>Cancel</Button>
          </div>
        </>
      ) : (
        <div className="row">
          <span className="grow muted">None saved.</span>
          <Button variant="secondary" size="small" onClick={() => setEditing(true)}>Add .env</Button>
        </div>
      )}
      {error ? <ErrorAlert>{error}</ErrorAlert> : null}
      <FieldDescription>
        Optional. Saved encrypted for this repository and written to the workspace as .env for its install, build and test scripts. Agents never read it and its
        values are hidden from logs; it is never committed. Without one, a committed <span className="mono">.env.example</span> is copied.
      </FieldDescription>
    </Field>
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
    <div className="page narrow">
      <Card>
        <CardHeader>
          <CardTitle level={1}>Start a run</CardTitle>
          <CardDescription>
            The factory clones the repository, understands it, plans and implements the change on a new <span className="mono">factory/…</span> branch, reviews it,
            and stops for your approval. Nothing is pushed until you confirm.
          </CardDescription>
        </CardHeader>
        {!project ? (
          <>
            <CardContent>
              <div className="stack">
                <Field>
                  <FieldLabel htmlFor="repo">Repository</FieldLabel>
                  <Input
                    id="repo"
                    mono
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && repo.trim() && !busy) void lookUp();
                    }}
                    placeholder="https://github.com/you/repo.git or a local path"
                    spellCheck={false}
                    autoFocus
                  />
                  <FieldDescription>
                    Private repositories: a token stored with <span className="mono">factory credentials add</span>, otherwise your machine's Git credentials.
                  </FieldDescription>
                </Field>
                {error ? <ErrorAlert>{error}</ErrorAlert> : null}
              </div>
            </CardContent>
            <CardFooter>
              <Button loading={busy} disabled={!repo.trim()} onClick={() => void lookUp()}>Continue</Button>
            </CardFooter>
          </>
        ) : (
          <>
            <CardContent>
              <div className="stack">
                <Item variant="outline">
                  <ItemMedia>
                    <span className="project-icon" aria-hidden>{project.name.slice(0, 1).toUpperCase()}</span>
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      {project.owner ? <span className="muted">{project.owner} / </span> : null}
                      {project.name}
                    </ItemTitle>
                    <ItemDescription lines={1}>
                      <span className="mono" title={project.source}>{project.source}</span>
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    <Button variant="secondary" size="small" disabled={busy} onClick={() => { setProject(undefined); setError(undefined); }}>Change</Button>
                  </ItemActions>
                </Item>
                {project.empty ? (
                  <Alert variant="success">
                    <AlertDescription>This repository is empty: the factory sets up a new project in it.</AlertDescription>
                  </Alert>
                ) : (
                  <Field>
                    <FieldLabel>Branch</FieldLabel>
                    <Select value={branch} onValueChange={setBranch}>
                      <SelectTrigger fullWidth>
                        <SelectValue placeholder="Choose a branch" />
                      </SelectTrigger>
                      <SelectContent>
                        {project.branches.map((b) => (
                          <SelectItem key={b} value={b}>{b}{b === project.defaultBranch ? " (default)" : ""}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldDescription>
                      Work starts from this branch, and the pull request targets it. {project.branches.length} branch{project.branches.length === 1 ? "" : "es"} found.
                    </FieldDescription>
                  </Field>
                )}
                <SandboxNotice info={info} remote={remote} trusted={trusted} setTrusted={setTrusted} />
                <RepoEnvField repo={project.source} env={project.env} onChange={(env) => setProject({ ...project, env })} />
                <McpSummary />
                <Field>
                  <FieldLabel htmlFor="task">What should change?</FieldLabel>
                  <Textarea id="task" rows={7} value={task} onChange={(e) => setTask(e.target.value)} placeholder={EXAMPLE_TASK} autoFocus />
                  <FieldDescription>Describe the outcome; be specific about names, messages and edge cases. The factory asks only if something critical is missing.</FieldDescription>
                </Field>
                {error ? <ErrorAlert>{error}</ErrorAlert> : null}
              </div>
            </CardContent>
            <CardFooter>
              <Button loading={busy} disabled={!task.trim() || (!project.empty && !branch)} onClick={() => void start()}>Start run</Button>
            </CardFooter>
          </>
        )}
      </Card>
    </div>
  );
}
