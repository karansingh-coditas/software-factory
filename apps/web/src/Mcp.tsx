/**
 * MCP servers page: connect MCP servers (a local command, a remote URL, or
 * pasted `mcpServers` JSON), choose which agents use each one, test the connection and sign in.
 */
import { useCallback, useEffect, useState } from "react";
import { api, type McpOverview, type McpServerView, type McpSpec } from "./api.ts";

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
    <div className="mcp-summary hint">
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

  if (!o) return <div className="page">{error ? <div className="error">{error}</div> : <div className="muted">Loading…</div>}</div>;

  return (
    <div className="page" style={{ maxWidth: 980 }}>
      <div className="card">
        <div className="run-head">
          <h1>MCP servers</h1>
          {!adding ? <button className="btn primary" onClick={() => { setAdding(true); setEditing(undefined); }}>+ Add server</button> : null}
        </div>
        <p className="muted" style={{ marginTop: 6 }}>
          MCP servers give the factory's agents access to what the repository cannot tell them, such as a library's documentation, an API, or your
          issue tracker. Each server goes only to the agents you tick. Tools with destructive names (delete, drop, …) are never offered.
        </p>
        <ol className="muted" style={{ marginTop: 6, paddingLeft: 20 }}>
          <li>Click <b>+ Add server</b> and choose how to connect: a <b>local</b> server started by a command (e.g. <span className="mono">npx -y @upstash/context7-mcp</span>), a <b>remote</b> server at an HTTP URL, or a pasted <span className="mono">mcpServers</span> JSON block.</li>
          <li>Add any environment variables or headers the server needs, such as an API token.</li>
          <li>Tick the agents that should use it, save, then use <b>Test</b> to check the connection (and sign in if the server asks).</li>
        </ol>
        <div className="hint">
          Saved in <span className="mono">{o.configPath}</span> (set <span className="mono">FACTORY_MCP_CONFIG</span> to move it). Changes apply to the next agent step of every run.
        </div>
        {!o.canEncrypt ? (
          <div className="notice warn" style={{ marginTop: 10, marginBottom: 0 }}>
            To paste tokens here, set <span className="mono">FACTORY_SECRET_KEY</span> in .env (tokens are stored encrypted with it). Without it, reference a variable from .env instead, e.g.{" "}
            <span className="mono">{"Authorization: Bearer ${GITHUB_TOKEN}"}</span>.
          </div>
        ) : null}
      </div>

      {error ? <div className="error">{error}</div> : null}
      {notice ? <div className="notice ok">{notice}</div> : null}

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
        <div className="card empty">
          No servers yet. Add a local server (a command such as <span className="mono">npx -y @upstash/context7-mcp</span>), a remote URL, or paste the{" "}
          <span className="mono">mcpServers</span> JSON block from an MCP client config.
        </div>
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
            act={act}
            onNotice={setNotice}
          />
        ),
      )}
    </div>
  );
}

function StatusBadge({ s }: { s: McpServerView }) {
  if (!s.enabled) return <span className="pill">off</span>;
  if (s.problem) return <span className="pill bad" title={s.problem}>not usable</span>;
  if (s.signingIn) return <span className="pill running">signing in…</span>;
  if (!s.status) return <span className="pill" title="Press Test to connect and list its tools">not tested</span>;
  if (s.status.ok) return <span className="pill ok" title={`tested ${new Date(s.status.at).toLocaleTimeString()}`}>connected · {s.status.tools.length} tool{s.status.tools.length === 1 ? "" : "s"}</span>;
  if (s.status.state === "needs-auth" || /auth|sign.?in|401/i.test(s.status.error ?? "")) return <span className="pill warn">needs sign-in</span>;
  return <span className="pill bad" title={s.status.error}>{s.status.state}</span>;
}

function ServerCard({ s, overview, busy, onEdit, act, onNotice }: {
  s: McpServerView;
  overview: McpOverview;
  busy: string | undefined;
  onEdit: () => void;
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
    <div className={`card mcp-server ${s.enabled ? "" : "disabled"}`}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 8 }}>
            <b className="mono">{s.name}</b>
            <span className="pill">{s.kind === "remote" ? "remote" : "local"}</span>
            <StatusBadge s={s} />
          </div>
          <div className="mono hint mcp-target" title={s.target}>{s.target}</div>
          {s.description ? <div className="hint">{s.description}</div> : null}
        </div>
        <div className="row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button className="btn" disabled={!!busy || !s.enabled} onClick={() => void act(`test:${s.name}`, () => api.mcpTest(s.name))}>
            {busy === `test:${s.name}` ? "Testing…" : "Test"}
          </button>
          {s.oauth ? (
            <button
              className="btn"
              disabled={!!busy || s.signingIn || !s.enabled}
              title="Sign in with OAuth in your browser"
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
            </button>
          ) : null}
          <button className="btn" disabled={!!busy} onClick={onEdit}>Edit</button>
          <button className="btn" disabled={!!busy} onClick={() => void act(`toggle:${s.name}`, () => api.mcpPatch(s.name, { enabled: !s.enabled }))}>{s.enabled ? "Disable" : "Enable"}</button>
          <button
            className="btn danger"
            disabled={!!busy}
            onClick={() => {
              if (window.confirm(`Remove the MCP server "${s.name}"? Agents stop using it from their next step.`)) void act(`rm:${s.name}`, () => api.mcpRemove(s.name));
            }}
          >
            Remove
          </button>
        </div>
      </div>
      {s.problem ? <div className="error" style={{ marginTop: 8 }}>{s.problem}</div> : null}
      {s.status && !s.status.ok && s.status.error ? <div className="error" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>{s.status.error}</div> : null}
      <div className="mcp-agents">
        <span className="hint">Used by:</span>
        {overview.roles.map((r) => (
          <label key={r} className="check">
            <input type="checkbox" checked={s.agents.includes(r)} disabled={!!busy} onChange={() => toggleAgent(r)} /> {AGENT_LABEL[r] ?? r}
          </label>
        ))}
      </div>
      {s.status?.ok ? (
        <div className="hint" style={{ marginTop: 6 }}>
          Tools offered: {offered.length ? offered.map((t) => <span key={t} className="mono mcp-tool">{t}</span>) : "none"}
          {hidden.length ? <> · never offered: {hidden.map((t) => <span key={t} className="mono mcp-tool off">{t}</span>)}</> : null}
        </div>
      ) : (
        <div className="hint" style={{ marginTop: 6 }}>
          Tools: allow <span className="mono">{s.allow.join(", ")}</span> · deny <span className="mono">{s.deny.join(", ") || "nothing"}</span>
        </div>
      )}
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

  return (
    <div className="card decision info spaced">
      <h2 style={{ marginTop: 0 }}>{server ? `Edit ${server.name}` : "Add an MCP server"}</h2>
      {!server ? (
        <div className="segmented" style={{ gridTemplateColumns: "1fr 1fr 1fr", maxWidth: 480, marginBottom: 12 }}>
          {([["local", "Local (command)"], ["remote", "Remote (URL)"], ["json", "Paste JSON"]] as const).map(([m, label]) => (
            <button key={m} className={mode === m ? "active" : ""} onClick={() => setMode(m)}>{label}</button>
          ))}
        </div>
      ) : null}
      <label className="field">
        Name
        <input type="text" value={name} disabled={!!server} onChange={(e) => setName(e.target.value)} placeholder={mode === "json" ? "only for a single entry without mcpServers" : "e.g. context7"} spellCheck={false} />
        {mode !== "json" ? <span className="hint">Letters, digits, - and _. Agents see its tools as <span className="mono">mcp__{name.replace(/[^A-Za-z0-9_]/g, "_") || "name"}__…</span></span> : null}
      </label>
      {mode === "json" ? (
        <label className="field">
          Configuration JSON
          <textarea rows={10} className="mono" value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} placeholder={'{\n  "mcpServers": {\n    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }\n  }\n}'} />
          <span className="hint">The standard <span className="mono">mcpServers</span> format used by most MCP clients. Tokens in it are stored encrypted. Agents and tool rules can be changed after adding.</span>
        </label>
      ) : mode === "local" ? (
        <>
          <label className="field">
            Command
            <input type="text" className="mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" spellCheck={false} />
          </label>
          <label className="field">
            Arguments, one per line
            <textarea rows={3} className="mono" value={args} onChange={(e) => setArgs(e.target.value)} placeholder={"-y\n@upstash/context7-mcp"} spellCheck={false} />
          </label>
          <label className="field">
            <span>Environment, one <span className="mono">NAME=value</span> per line</span>
            <textarea rows={3} className="mono" value={env} onChange={(e) => setEnv(e.target.value)} placeholder={"API_KEY=${CONTEXT7_API_KEY}"} spellCheck={false} />
            <span className="hint">Use <span className="mono">{"${VAR}"}</span> to read a value from .env. Values of names like *_KEY, *_TOKEN or *_SECRET are stored encrypted; <span className="mono">{MASK}</span> keeps a stored value.</span>
          </label>
        </>
      ) : (
        <>
          <label className="field">
            URL
            <input type="text" className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" spellCheck={false} />
            <span className="hint">Streamable HTTP. Leave the headers empty for servers that use OAuth, then press Sign in.</span>
          </label>
          <label className="field">
            <span>Headers, one <span className="mono">Name: value</span> per line</span>
            <textarea rows={2} className="mono" value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder={"Authorization: Bearer ${GITHUB_TOKEN}"} spellCheck={false} />
            <span className="hint">Header values are stored encrypted, unless they reference .env with <span className="mono">{"${VAR}"}</span>.</span>
          </label>
        </>
      )}
      {mode !== "json" ? (
        <>
          <label className="field">
            What it offers (optional)
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Up-to-date documentation for libraries and frameworks" />
            <span className="hint">Shown to the agents, so they know when to use it.</span>
          </label>
          <div className="field">
            Used by
            <div className="mcp-agents" style={{ marginTop: 4 }}>
              {overview.roles.map((r) => (
                <label key={r} className="check">
                  <input type="checkbox" checked={agents.includes(r)} onChange={() => setAgents(agents.includes(r) ? agents.filter((a) => a !== r) : [...agents, r])} /> {AGENT_LABEL[r] ?? r}
                </label>
              ))}
            </div>
          </div>
          <div className="row" style={{ gap: 12, alignItems: "flex-start" }}>
            <label className="field grow">
              Allow tools
              <input type="text" className="mono" value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="*" spellCheck={false} />
              <span className="hint">Comma-separated names or patterns; <span className="mono">*</span> = all.</span>
            </label>
            <label className="field grow">
              Never offer
              <input type="text" className="mono" value={deny} onChange={(e) => setDeny(e.target.value)} spellCheck={false} />
              <span className="hint">Checked first.</span>
            </label>
          </div>
        </>
      ) : null}
      {error ? <div className="error">{error}</div> : null}
      <div className="row">
        <button className="btn primary" disabled={busy || (mode === "json" ? !json.trim() : !name.trim() || (mode === "local" ? !command.trim() : !url.trim()))} onClick={() => void save()}>
          {busy ? "Saving…" : server ? "Save" : "Add server"}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
