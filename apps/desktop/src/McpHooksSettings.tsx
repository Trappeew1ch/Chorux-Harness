import { useEffect, useState } from "react";
import { Download, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
  hooksSave,
  hooksStatus,
  mcpImportExternal,
  mcpReload,
  mcpRemoveServer,
  mcpSaveServer,
  mcpStatus,
} from "./api";
import type {
  CommandHookMatcher,
  LifecycleHookEvent,
  LifecycleHooksConfig,
  McpServerConfigEntry,
  McpServerRuntimeStatus,
} from "./types";
import { classNames } from "./util";
import { CustomSelect } from "./CustomSelect";

const HOOK_EVENTS: LifecycleHookEvent[] = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "Notification",
];

export function McpSettingsPanel({
  cwd,
  onToast,
}: {
  cwd: string;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}) {
  const [servers, setServers] = useState<McpServerRuntimeStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<"global" | "project">("global");
  const [expandedTools, setExpandedTools] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    try {
      const res = await mcpStatus(cwd);
      setServers(res.servers ?? []);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [cwd]);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const entry: McpServerConfigEntry = transport === "stdio"
        ? {
            name: name.trim(),
            transport: "stdio",
            command: command.trim(),
            args: args.trim() ? args.trim().split(/\s+/) : [],
            enabled: true,
            scope,
          }
        : {
            name: name.trim(),
            transport: "http",
            url: url.trim(),
            enabled: true,
            scope,
          };
      const res = await mcpSaveServer(cwd, entry);
      setServers(res.servers ?? []);
      setAdding(false);
      setName("");
      setCommand("");
      setArgs("");
      setUrl("");
      onToast(`Saved MCP server "${entry.name}"`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-panel">
      <div className="settings-head-row">
        <div>
          <h2 className="settings-group-title" style={{ marginTop: 0 }}>Configured MCP Servers</h2>
          <p className="settings-sub">
            Connect stdio or HTTP Model Context Protocol servers globally (<code>~/.chorux/mcp.json</code>)
            or per workspace (<code>.chorux/mcp.json</code>).
          </p>
        </div>
        <div className="settings-actions-cluster">
          <button
            type="button"
            className="ghost-mini"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await mcpImportExternal(cwd, "global");
                setServers(res.servers ?? []);
                onToast(
                  res.imported.length
                    ? `Imported ${res.imported.length}: ${res.imported.join(", ")}`
                    : "No new Claude Code / OpenCode MCP configs found",
                  "info",
                );
              } catch (err) {
                onToast(err instanceof Error ? err.message : String(err), "error");
              } finally { setBusy(false); }
            }}
          >
            <Download size={12} /> Import Claude/OpenCode
          </button>
          <button
            type="button"
            className="ghost-mini"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await mcpReload(cwd);
                setServers(res.servers ?? []);
                onToast("Reloaded MCP servers", "success");
              } catch (err) {
                onToast(err instanceof Error ? err.message : String(err), "error");
              } finally { setBusy(false); }
            }}
          >
            <RefreshCw size={12} /> Reload
          </button>
          <button type="button" className="primary-mini" onClick={() => setAdding((v) => !v)}>
            <Plus size={12} /> Add server
          </button>
        </div>
      </div>

      {adding && (
        <form className="mcp-add-form" onSubmit={(e) => void handleAdd(e)}>
          <div className="mcp-form-grid">
            <label>
              <span>Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="github" required />
            </label>
            <div className="bot-field">
              <span>Scope</span>
              <CustomSelect
                size="sm"
                ariaLabel="MCP scope"
                value={scope}
                options={[
                  { value: "global", label: "Global (~/.chorux/mcp.json)" },
                  { value: "project", label: "Workspace (.chorux/mcp.json)" },
                ]}
                onChange={(val) => setScope(val as "global" | "project")}
              />
            </div>
            <div className="bot-field">
              <span>Transport</span>
              <CustomSelect
                size="sm"
                ariaLabel="MCP transport"
                value={transport}
                options={[
                  { value: "stdio", label: "stdio" },
                  { value: "http", label: "HTTP" },
                ]}
                onChange={(val) => setTransport(val as "stdio" | "http")}
              />
            </div>
          </div>
          {transport === "stdio" ? (
            <div className="mcp-form-grid">
              <label>
                <span>Command</span>
                <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" required />
              </label>
              <label style={{ gridColumn: "span 2" }}>
                <span>Arguments</span>
                <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-github" />
              </label>
            </div>
          ) : (
            <label>
              <span>Server URL</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" required />
            </label>
          )}
          <div className="mcp-form-actions">
            <button type="button" className="ghost-mini" onClick={() => setAdding(false)}>Cancel</button>
            <button type="submit" className="primary-mini" disabled={busy}>Save &amp; Connect</button>
          </div>
        </form>
      )}

      <div className="settings-group">
        {loading ? (
          <div className="settings-row"><span>Loading MCP servers…</span></div>
        ) : !servers.length ? (
          <div className="settings-row">
            <div>
              <b>No MCP servers configured</b>
              <span>Add one above or import existing configs from Claude Code / OpenCode.</span>
            </div>
          </div>
        ) : servers.map((srv) => {
          const rowKey = `${srv.scope}:${srv.name}`;
          return (
            <div key={rowKey} className="mcp-server-card">
              <div className="mcp-server-top">
                <span className={classNames("status-dot", srv.enabled === false ? "idle" : srv.connected ? "ok" : "error")} />
                <div className="mcp-server-info">
                  <div className="mcp-server-title">
                    <b>{srv.name}</b>
                    <span className="mcp-badge">{srv.scope}</span>
                    <span className="mcp-badge">{srv.transport}</span>
                    <span className="mcp-badge">{srv.toolCount} tools</span>
                  </div>
                  <div className="mcp-server-sub">
                    {srv.error
                      ? <span className="mcp-err">{srv.error}</span>
                      : <span>{srv.command ? `${srv.command} ${(srv.args ?? []).join(" ")}` : srv.url}</span>}
                  </div>
                </div>
                <div className="mcp-server-actions">
                  {srv.tools.length > 0 && (
                    <button
                      type="button"
                      className="ghost-mini"
                      onClick={() => setExpandedTools((v) => (v === rowKey ? null : rowKey))}
                    >
                      {expandedTools === rowKey ? "Hide tools" : "Tools"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost-mini"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const res = await mcpSaveServer(cwd, { ...srv, enabled: srv.enabled === false });
                        setServers(res.servers ?? []);
                      } finally { setBusy(false); }
                    }}
                  >
                    {srv.enabled === false ? "Enable" : "Disable"}
                  </button>
                  {confirmRemove === rowKey ? (
                    <>
                      <button
                        type="button"
                        className="ghost-mini danger"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            const res = await mcpRemoveServer(cwd, srv.name, srv.scope);
                            setServers(res.servers ?? []);
                            setConfirmRemove(null);
                          } finally { setBusy(false); }
                        }}
                      >
                        Confirm
                      </button>
                      <button type="button" className="ghost-mini" onClick={() => setConfirmRemove(null)}>Cancel</button>
                    </>
                  ) : (
                    <button type="button" className="ghost-mini danger" onClick={() => setConfirmRemove(rowKey)}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
              {expandedTools === rowKey && (
                <div className="mcp-tools-list">
                  {srv.tools.map((t) => (
                    <div key={t.fullName} className="mcp-tool-item">
                      <code>{t.name}</code>
                      <span>{t.description}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function HooksSettingsPanel({
  cwd,
  onToast,
}: {
  cwd: string;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}) {
  const [scope, setScope] = useState<"project" | "global">("project");
  const [hooks, setHooks] = useState<LifecycleHooksConfig>({});
  const [busy, setBusy] = useState(false);

  async function load(targetScope: "project" | "global") {
    try {
      const res = await hooksStatus(cwd);
      setHooks((targetScope === "project" ? res.project : res.global) ?? {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  useEffect(() => {
    void load(scope);
  }, [cwd, scope]);

  async function save(next: LifecycleHooksConfig) {
    setBusy(true);
    try {
      await hooksSave(cwd, next, scope);
      setHooks(next);
      onToast(`Saved ${scope} lifecycle hooks`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
    }
  }

  function addHook(event: LifecycleHookEvent) {
    const existing = hooks[event] ?? [];
    const next: LifecycleHooksConfig = {
      ...hooks,
      [event]: [...existing, { matcher: event.includes("ToolUse") ? "Edit|Write" : "*", command: "" }],
    };
    setHooks(next);
  }

  function updateEntry(event: LifecycleHookEvent, idx: number, patch: Partial<CommandHookMatcher>) {
    const list = [...(hooks[event] ?? [])];
    list[idx] = { ...list[idx], ...patch };
    setHooks({ ...hooks, [event]: list });
  }

  function removeEntry(event: LifecycleHookEvent, idx: number) {
    const list = [...(hooks[event] ?? [])];
    list.splice(idx, 1);
    const next = { ...hooks };
    if (list.length) next[event] = list;
    else delete next[event];
    setHooks(next);
  }

  return (
    <section className="settings-panel">
      <div className="settings-head-row">
        <div>
          <h2 className="settings-group-title" style={{ marginTop: 0 }}>Lifecycle Shell Hooks</h2>
          <p className="settings-sub">
            Run deterministic shell hooks on tool calls, prompt submits, and turn completion.
            Exit code <code>2</code> blocks execution and feeds <code>stderr</code> back to the agent.
          </p>
        </div>
        <div className="settings-actions-cluster">
          <div style={{ minWidth: 210 }}>
            <CustomSelect
              size="sm"
              ariaLabel="Hooks scope"
              value={scope}
              options={[
                { value: "project", label: "Workspace (.chorux/hooks.json)" },
                { value: "global", label: "Global (~/.chorux/hooks.json)" },
              ]}
              onChange={(val) => setScope(val as "project" | "global")}
            />
          </div>
          <button type="button" className="primary-mini" disabled={busy} onClick={() => void save(hooks)}>
            Save hooks
          </button>
        </div>
      </div>

      <div className="hooks-events-list">
        {HOOK_EVENTS.map((ev) => {
          const items = hooks[ev] ?? [];
          return (
            <div key={ev} className="hook-event-card">
              <div className="hook-event-head">
                <div>
                  <b>{ev}</b>
                  <span>{ev === "PreToolUse" ? "Runs before tool execution (exit 2 blocks)" : ev === "PostToolUse" ? "Runs after tool finishes" : ev === "UserPromptSubmit" ? "Runs when user submits a prompt" : ev === "Stop" ? "Runs at turn end" : "Runs on agent notifications"}</span>
                </div>
                <button type="button" className="ghost-mini" onClick={() => addHook(ev)}>
                  <Plus size={12} /> Add
                </button>
              </div>
              {items.map((item, idx) => (
                <div key={idx} className="hook-matcher-row">
                  <input
                    className="hook-matcher-input"
                    value={item.matcher ?? "*"}
                    onChange={(e) => updateEntry(ev, idx, { matcher: e.target.value })}
                    placeholder="Matcher (e.g. Bash|Edit)"
                  />
                  <input
                    className="hook-command-input"
                    value={item.command}
                    onChange={(e) => updateEntry(ev, idx, { command: e.target.value })}
                    placeholder="Shell command (receives JSON payload via stdin)"
                  />
                  <button type="button" className="ghost-mini danger" onClick={() => removeEntry(ev, idx)} aria-label="Remove hook">
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}
