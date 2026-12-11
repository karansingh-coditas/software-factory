/**
 * MCP servers page: connect MCP servers (a local command, a remote URL, or
 * pasted `mcpServers` JSON), choose which agents use each one, test the connection and sign in.
 */
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  Label,
  PageState,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@coditas-ai/sunset-ui";
import { PlusIcon } from "@phosphor-icons/react";
import { api, type McpOverview, type McpServerView, type McpSpec } from "./api.ts";
import { ErrorAlert, useConfirm } from "./components.tsx";

const AGENT_LABEL: Record<string, string> = {
  triage: "Triage",
  explorer: "Explorer",
  planner: "Planner",
  replanner: "Re-planner",
  implementer: "Implementer",
  analyst: "Failure analyst",
  reviewer: "Reviewers",
  composer: "Commit messages",
};
const MASK = "••••••";

/** One-line summary on the Start-a-run page. */
export function McpSummary() {
  const [o, setO] = useState<McpOverview>();
  useEffect(() => {
    api.mcp().then(setO, () => {});
  }, []);
  if (!o) return null;
  const on = o.servers.filter((s) => s.enabled);
  return (
    <div className="hint">
      {on.length ? (
        <>
          MCP: {on.map((s, i) => (
            <span key={s.name}>
              {i ? ", " : ""}
              <span className="mono">{s.name}</span>
              {s.status ? (s.status.ok ? " ✓" : " ✕") : ""}
            </span>
          ))}
          {o.servers.length > on.length ? `, ${o.servers.length - on.length} off` : ""} · <a href="#/mcp">manage</a>
        </>
      ) : (
        <>No MCP servers connected. Agents can use documentation or API servers you connect · <a href="#/mcp">connect one</a></>
      )}
    </div>
  );
}

export function McpPage() {
  const [o, setO] = useState<McpOverview>();
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirm, confirmDialog] = useConfirm();

  const load = useCallback(() => api.mcp().then(setO, (e: Error) => setError(e.message)), []);
  useEffect(() => {
    void load();
  }, [load]);
  // While a sign-in is open in the browser, keep the page current.
  useEffect(() => {
    if (!o?.servers.some((s) => s.signingIn)) return;
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [o, load]);

  const act = async (key: string, fn: () => Promise<McpOverview | undefined>) => {
    setBusy(key);
    setError(undefined);
    setNotice(undefined);
    try {
      const next = await fn();
      if (next) setO(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  if (!o) return <div className="page">{error ? <ErrorAlert>{error}</ErrorAlert> : <PageState state="loading" title="Loading MCP servers…" />}</div>;

  return (
    <div className="page">
      <Card>
        <CardHeader>
          <CardTitle level={1}>MCP servers</CardTitle>
          <CardDescription>
            MCP servers give the factory's agents access to what the repository cannot tell them, such as a library's documentation, an API, or your
            issue tracker. Each server goes only to the agents you tick. Tools with destructive names (delete, drop, …) are never offered.
          </CardDescription>
          {!adding ? (
            <CardAction>
              <Button size="small" onClick={() => { setAdding(true); setEditing(undefined); }}>
                <PlusIcon /> Add server
              </Button>
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent>
          <div className="stack">
            <ol className="steps muted">
              <li>Click <b>Add server</b> and choose how to connect: a <b>local</b> server started by a command (e.g. <span className="mono">npx -y @upstash/context7-mcp</span>), a <b>remote</b> server at an HTTP URL, or a pasted <span className="mono">mcpServers</span> JSON block.</li>
              <li>Add any environment variables or headers the server needs, such as an API token.</li>
              <li>Tick the agents that should use it, save, then use <b>Test</b> to check the connection (and sign in if the server asks).</li>
            </ol>
            <div className="hint">
              Saved in <span className="mono">{o.configPath}</span> (set <span className="mono">FACTORY_MCP_CONFIG</span> to move it). Changes apply to the next agent step of every run.
            </div>
            {!o.canEncrypt ? (
              <Alert variant="warning">
                <AlertDescription>
                  To paste tokens here, set <span className="mono">FACTORY_SECRET_KEY</span> in .env (tokens are stored encrypted with it). Without it, reference a variable from .env instead, e.g.{" "}
                  <span className="mono">{"Authorization: Bearer ${GITHUB_TOKEN}"}</span>.
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {error ? <ErrorAlert>{error}</ErrorAlert> : null}
      {notice ? (
        <Alert variant="success">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}

      {adding ? (
        <ServerForm
          overview={o}
          onCancel={() => setAdding(false)}
          onSaved={(next, msg) => {
            setO(next);
            setAdding(false);
            setNotice(msg);
          }}
        />
      ) : null}

      {o.servers.length === 0 && !adding ? (
        <Card>
          <CardContent>
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No servers yet</EmptyTitle>
                <EmptyDescription>
                  Add a local server (a command such as <span className="mono">npx -y @upstash/context7-mcp</span>), a remote URL, or paste the{" "}
                  <span className="mono">mcpServers</span> JSON block from an MCP client config.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        </Card>
      ) : null}

      {o.servers.map((s) =>
        editing === s.name ? (
          <ServerForm
            key={s.name}
            overview={o}
            server={s}
            onCancel={() => setEditing(undefined)}
            onSaved={(next, msg) => {
              setO(next);
              setEditing(undefined);
              setNotice(msg);
            }}
          />
        ) : (
          <ServerCard
            key={s.name}
            s={s}
            overview={o}
            busy={busy}
            onEdit={() => { setEditing(s.name); setAdding(false); }}
            onRemove={async () => {
              if (await confirm({ title: `Remove the MCP server "${s.name}"?`, description: "Agents stop using it from their next step.", action: "Remove", destructive: true })) {
                void act(`rm:${s.name}`, () => api.mcpRemove(s.name));
              }
            }}
            act={act}
            onNotice={setNotice}
          />
        ),
      )}
      {confirmDialog}
    </div>
  );
}

/** A badge with an explanation on hover, when there is one. */
function TipBadge({ variant, tip, children }: { variant: "secondary" | "destructive" | "info" | "success" | "warning"; tip?: string | undefined; children: React.ReactNode }) {
  const badge = <Badge variant={variant}>{children}</Badge>;
  if (!tip) return badge;
  return (
    <Tooltip>
      <TooltipTrigger merge>
        <span>{badge}</span>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

function StatusBadge({ s }: { s: McpServerView }) {
  if (!s.enabled) return <TipBadge variant="secondary">off</TipBadge>;
  if (s.problem) return <TipBadge variant="destructive" tip={s.problem}>not usable</TipBadge>;
  if (s.signingIn) return <TipBadge variant="info">signing in…</TipBadge>;
  if (!s.status) return <TipBadge variant="secondary" tip="Press Test to connect and list its tools">not tested</TipBadge>;
  if (s.status.ok) return <TipBadge variant="success" tip={`tested ${new Date(s.status.at).toLocaleTimeString()}`}>connected · {s.status.tools.length} tool{s.status.tools.length === 1 ? "" : "s"}</TipBadge>;
  if (s.status.state === "needs-auth" || /auth|sign.?in|401/i.test(s.status.error ?? "")) return <TipBadge variant="warning">needs sign-in</TipBadge>;
  return <TipBadge variant="destructive" tip={s.status.error}>{s.status.state}</TipBadge>;
}

/** A checkbox per agent role. */
function AgentChecks({ roles, checked, disabled, onToggle, idPrefix }: { roles: string[]; checked: string[]; disabled?: boolean; onToggle: (role: string) => void; idPrefix: string }) {
  return (
    <div className="mcp-agents">
      {roles.map((r) => (
        <span key={r} className="check-row">
          <Checkbox id={`${idPrefix}-${r}`} checked={checked.includes(r)} disabled={disabled} onCheckedChange={() => onToggle(r)} />
          <Label htmlFor={`${idPrefix}-${r}`}>{AGENT_LABEL[r] ?? r}</Label>
        </span>
      ))}
    </div>
  );
}

function ServerCard({ s, overview, busy, onEdit, onRemove, act, onNotice }: {
  s: McpServerView;
  overview: McpOverview;
  busy: string | undefined;
  onEdit: () => void;
  onRemove: () => void;
  act: (key: string, fn: () => Promise<McpOverview | undefined>) => Promise<void>;
  onNotice: (m: string | undefined) => void;
}) {
  const offered = s.status?.tools.filter((t) => !s.deny.some((p) => glob(t, p)) && s.allow.some((p) => glob(t, p))) ?? [];
  const hidden = s.status?.tools.filter((t) => !offered.includes(t)) ?? [];
  const toggleAgent = (role: string) => {
    const agents = s.agents.includes(role) ? s.agents.filter((a) => a !== role) : [...s.agents, role];
    void act(`agents:${s.name}`, () => api.mcpPatch(s.name, { agents }));
  };
  return (
    <div className={s.enabled ? undefined : "mcp-disabled"}>
      <Card size="sm">
        <CardHeader>
          <div className="row">
            <b className="mono">{s.name}</b>
            <Badge variant="outline">{s.kind === "remote" ? "remote" : "local"}</Badge>
            <StatusBadge s={s} />
          </div>
          <CardDescription>
            <span className="mono mcp-target" title={s.target}>{s.target}</span>
            {s.description ? <span className="mcp-desc">{s.description}</span> : null}
          </CardDescription>
          <CardAction>
            <div className="row">
              <Button variant="secondary" size="small" loading={busy === `test:${s.name}`} disabled={!!busy || !s.enabled} onClick={() => void act(`test:${s.name}`, () => api.mcpTest(s.name))}>
                Test
              </Button>
              {s.oauth ? (
                <Tooltip>
                  <TooltipTrigger merge>
                    <Button
                      variant="secondary"
                      size="small"
                      disabled={!!busy || s.signingIn || !s.enabled}
                      onClick={() =>
                        void act(`login:${s.name}`, async () => {
                          const r = await api.mcpLogin(s.name);
                          onNotice(r.url ? "A sign-in page opened in your browser. Finish there, then this page updates." : "Sign-in started: finish it in the browser window that opened.");
                          if (r.url) window.open(r.url, "_blank", "noopener");
                          return r.overview;
                        })
                      }
                    >
                      {s.signingIn ? "Signing in…" : "Sign in"}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Sign in with OAuth in your browser</TooltipContent>
                </Tooltip>
              ) : null}
              <Button variant="secondary" size="small" disabled={!!busy} onClick={onEdit}>Edit</Button>
              <Button variant="secondary" size="small" disabled={!!busy} onClick={() => void act(`toggle:${s.name}`, () => api.mcpPatch(s.name, { enabled: !s.enabled }))}>{s.enabled ? "Disable" : "Enable"}</Button>
              <Button variant="outline-destructive" size="small" disabled={!!busy} onClick={onRemove}>Remove</Button>
            </div>
          </CardAction>
        </CardHeader>
        <CardContent>
          <div className="stack">
            {s.problem ? <ErrorAlert>{s.problem}</ErrorAlert> : null}
            {s.status && !s.status.ok && s.status.error ? <ErrorAlert><span className="pre-wrap">{s.status.error}</span></ErrorAlert> : null}
            <div className="row">
              <span className="hint">Used by:</span>
              <AgentChecks roles={overview.roles} checked={s.agents} disabled={!!busy} onToggle={toggleAgent} idPrefix={`agents-${s.name}`} />
            </div>
            {s.status?.ok ? (
              <div className="hint">
                Tools offered: {offered.length ? offered.map((t) => <span key={t} className="mono mcp-tool">{t}</span>) : "none"}
                {hidden.length ? <> · never offered: {hidden.map((t) => <span key={t} className="mono mcp-tool off">{t}</span>)}</> : null}
              </div>
            ) : (
              <div className="hint">
                Tools: allow <span className="mono">{s.allow.join(", ")}</span> · deny <span className="mono">{s.deny.join(", ") || "nothing"}</span>
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function glob(name: string, pattern: string): boolean {
  return new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i").test(name);
}

/** "KEY=value" (env) or "Name: value" (headers) lines ↔ a map. */
const toLines = (m: Record<string, string> | undefined, sep: string) => Object.entries(m ?? {}).map(([k, v]) => `${k}${sep}${v}`).join("\n");
function fromLines(text: string, sep: "=" | ":", what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(sep);
    if (i <= 0) throw new Error(`${what}: "${line}" should look like NAME${sep === "=" ? "=" : ": "}value`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
const list = (text: string) => text.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

function ServerForm({ overview, server, onCancel, onSaved }: { overview: McpOverview; server?: McpServerView; onCancel: () => void; onSaved: (o: McpOverview, msg: string) => void }) {
  const spec = server?.spec;
  const [mode, setMode] = useState<"local" | "remote" | "json">(server?.kind ?? "local");
  const [name, setName] = useState(server?.name ?? "");
  const [command, setCommand] = useState(spec?.command ?? "");
  const [args, setArgs] = useState((spec?.args ?? []).join("\n"));
  const [env, setEnv] = useState(toLines(spec?.env, "="));
  const [url, setUrl] = useState(spec?.url ?? "");
  const [headers, setHeaders] = useState(toLines(spec?.headers, ": "));
  const [description, setDescription] = useState(spec?.description ?? "");
  const [agents, setAgents] = useState<string[]>(server?.agents ?? overview.defaultAgents);
  const [allow, setAllow] = useState((server?.allow ?? ["*"]).join(", "));
  const [deny, setDeny] = useState((server?.deny ?? overview.defaultDeny).join(", "));
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // Unchanged masked values keep the stored secret.
  const keep = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === MASK ? overview.keepSecret : v]));

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (mode === "json") {
        const r = await api.mcpImport(json, name.trim() || undefined);
        onSaved(r.overview, `Added ${r.names.join(", ")}. Press Test to check the connection.`);
        return;
      }
      const tools = { allow: list(allow), deny: list(deny) };
      const base: McpSpec = {
        ...(description.trim() ? { description: description.trim() } : {}),
        agents,
        enabled: server?.enabled ?? true,
        tools: { ...(tools.allow.length && !(tools.allow.length === 1 && tools.allow[0] === "*") ? { allow: tools.allow } : {}), deny: tools.deny },
      };
      const next: McpSpec =
        mode === "local"
          ? { ...base, command: command.trim(), ...(list(args.replace(/\n/g, ",")).length ? { args: args.split("\n").map((a) => a.trim()).filter(Boolean) } : {}), ...(env.trim() ? { env: keep(fromLines(env, "=", "Environment")) } : {}) }
          : { ...base, url: url.trim(), ...(headers.trim() ? { headers: keep(fromLines(headers, ":", "Headers")) } : {}) };
      const o = await api.mcpPut(name.trim(), next);
      onSaved(o, `${server ? "Saved" : "Added"} ${name.trim()}. Press Test to check the connection.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const id = (field: string) => `mcp-${server?.name ?? "new"}-${field}`;

  return (
    <Card attention>
      <CardHeader>
        <CardTitle>{server ? `Edit ${server.name}` : "Add an MCP server"}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="stack">
          {!server ? (
            <div>
              <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={mode} onValueChange={(v: string) => { if (v) setMode(v as typeof mode); }}>
                <ToggleGroupItem value="local">Local (command)</ToggleGroupItem>
                <ToggleGroupItem value="remote">Remote (URL)</ToggleGroupItem>
                <ToggleGroupItem value="json">Paste JSON</ToggleGroupItem>
              </ToggleGroup>
            </div>
          ) : null}
          <Field>
            <FieldLabel htmlFor={id("name")}>Name</FieldLabel>
            <Input id={id("name")} mono value={name} disabled={!!server} onChange={(e) => setName(e.target.value)} placeholder={mode === "json" ? "only for a single entry without mcpServers" : "e.g. context7"} spellCheck={false} />
            {mode !== "json" ? (
              <FieldDescription>Letters, digits, - and _. Agents see its tools as <span className="mono">mcp__{name.replace(/[^A-Za-z0-9_]/g, "_") || "name"}__…</span></FieldDescription>
            ) : null}
          </Field>
          {mode === "json" ? (
            <Field>
              <FieldLabel htmlFor={id("json")}>Configuration JSON</FieldLabel>
              <Textarea id={id("json")} rows={10} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} placeholder={'{\n  "mcpServers": {\n    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }\n  }\n}'} />
              <FieldDescription>The standard <span className="mono">mcpServers</span> format used by most MCP clients. Tokens in it are stored encrypted. Agents and tool rules can be changed after adding.</FieldDescription>
            </Field>
          ) : mode === "local" ? (
            <>
              <Field>
                <FieldLabel htmlFor={id("command")}>Command</FieldLabel>
                <Input id={id("command")} mono value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" spellCheck={false} />
              </Field>
              <Field>
                <FieldLabel htmlFor={id("args")}>Arguments, one per line</FieldLabel>
                <Textarea id={id("args")} rows={3} value={args} onChange={(e) => setArgs(e.target.value)} placeholder={"-y\n@upstash/context7-mcp"} spellCheck={false} />
              </Field>
              <Field>
                <FieldLabel htmlFor={id("env")}>Environment, one <span className="mono">NAME=value</span> per line</FieldLabel>
                <Textarea id={id("env")} rows={3} value={env} onChange={(e) => setEnv(e.target.value)} placeholder={"API_KEY=${CONTEXT7_API_KEY}"} spellCheck={false} />
                <FieldDescription>Use <span className="mono">{"${VAR}"}</span> to read a value from .env. Values of names like *_KEY, *_TOKEN or *_SECRET are stored encrypted; <span className="mono">{MASK}</span> keeps a stored value.</FieldDescription>
              </Field>
            </>
          ) : (
            <>
              <Field>
                <FieldLabel htmlFor={id("url")}>URL</FieldLabel>
                <Input id={id("url")} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" spellCheck={false} />
                <FieldDescription>Streamable HTTP. Leave the headers empty for servers that use OAuth, then press Sign in.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor={id("headers")}>Headers, one <span className="mono">Name: value</span> per line</FieldLabel>
                <Textarea id={id("headers")} rows={2} value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder={"Authorization: Bearer ${GITHUB_TOKEN}"} spellCheck={false} />
                <FieldDescription>Header values are stored encrypted, unless they reference .env with <span className="mono">{"${VAR}"}</span>.</FieldDescription>
              </Field>
            </>
          )}
          {mode !== "json" ? (
            <>
              <Field>
                <FieldLabel htmlFor={id("description")}>What it offers (optional)</FieldLabel>
                <Input id={id("description")} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Up-to-date documentation for libraries and frameworks" />
                <FieldDescription>Shown to the agents, so they know when to use it.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel>Used by</FieldLabel>
                <AgentChecks
                  roles={overview.roles}
                  checked={agents}
                  onToggle={(r) => setAgents(agents.includes(r) ? agents.filter((a) => a !== r) : [...agents, r])}
                  idPrefix={id("agent")}
                />
              </Field>
              <div className="two-col">
                <Field>
                  <FieldLabel htmlFor={id("allow")}>Allow tools</FieldLabel>
                  <Input id={id("allow")} mono value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="*" spellCheck={false} />
                  <FieldDescription>Comma-separated names or patterns; <span className="mono">*</span> = all.</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor={id("deny")}>Never offer</FieldLabel>
                  <Input id={id("deny")} mono value={deny} onChange={(e) => setDeny(e.target.value)} spellCheck={false} />
                  <FieldDescription>Checked first.</FieldDescription>
                </Field>
              </div>
            </>
          ) : null}
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        </div>
      </CardContent>
      <CardFooter>
        <div className="row">
          <Button loading={busy} disabled={mode === "json" ? !json.trim() : !name.trim() || (mode === "local" ? !command.trim() : !url.trim())} onClick={() => void save()}>
            {server ? "Save" : "Add server"}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
        </div>
      </CardFooter>
    </Card>
  );
}
