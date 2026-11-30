import { useEffect, useId, useState } from "react";
import {
  ArrowLeft, ArrowRight, Asterisk, Box, ChevronRight, FolderOpen, History, Loader2, RefreshCw, Search, Terminal, X,
} from "lucide-react";
import { api } from "./api";
import type { ExternalChatProvider, ExternalConversation, Session, SessionImportCatalog } from "./types";
import { baseName, formatDateTime } from "./util";
import { chooseWorkspaceFolder } from "./workspace-folder";
import "./session-import.css";

const SOURCE_ICONS = { codex: Terminal, claude: Asterisk, opencode: Box } as const;
const SOURCE_LABELS = { codex: "Codex", claude: "Claude Code", opencode: "OpenCode" } as const;
const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function labelFor(provider: ExternalChatProvider, catalog: SessionImportCatalog | null) {
  return catalog?.sources.find((source) => source.provider === provider)?.label ?? SOURCE_LABELS[provider];
}

function dateIsKnown(timestamp: number) {
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e15;
}

function SourceIcon({ provider }: { provider: ExternalChatProvider }) {
  const Icon = SOURCE_ICONS[provider] ?? History;
  return (
    <span className="session-import-source-icon" data-provider={provider} aria-hidden="true">
      <Icon size={16} strokeWidth={1.7} />
    </span>
  );
}

interface Props {
  onBack: () => void;
  onImported: (session: Session, importedMessages: number) => void;
  defaultWorkspace?: string;
}

export function SessionImport({ onBack, onImported, defaultWorkspace }: Props) {
  const headingId = useId();
  const [catalog, setCatalog] = useState<SessionImportCatalog | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState<ExternalChatProvider>();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [destination, setDestination] = useState<string>();
  const [busy, setBusy] = useState<"folder" | "import">();
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setCatalogError("");
    void api.sessionImports(controller.signal).then((next) => {
      if (!controller.signal.aborted) setCatalog(next);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setCatalogError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [refresh]);

  const allConversations = catalog?.conversations ?? [];
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = allConversations.filter((conversation) => {
    if (provider && conversation.provider !== provider) return false;
    const content = [conversation.title, conversation.cwd, labelFor(conversation.provider, catalog)].join(" ").toLocaleLowerCase();
    return words.every((word) => content.includes(word));
  });
  const selected = visible.find((conversation) => conversation.id === selectedId);
  const folder = destination ?? selected?.cwd;
  const countsByProvider = allConversations.reduce<Record<string, number>>((acc, item) => {
    acc[item.provider] = (acc[item.provider] ?? 0) + 1;
    return acc;
  }, {});

  function moveSelection(delta: 1 | -1) {
    if (!visible.length || busy) return;
    const idx = visible.findIndex((item) => item.id === selectedId);
    const nextIdx = idx < 0 ? (delta > 0 ? 0 : visible.length - 1) : (idx + delta + visible.length) % visible.length;
    select(visible[nextIdx]);
  }

  function select(conversation: ExternalConversation) {
    if (selectedId !== conversation.id) {
      setDestination(undefined);
      setActionError("");
    }
    setSelectedId(conversation.id);
  }

  async function pickFolder() {
    if (busy) return;
    setBusy("folder");
    setActionError("");
    try {
      const path = await chooseWorkspaceFolder("Choose the workspace for this conversation");
      if (path) setDestination(path);
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(undefined); }
  }

  async function importSelected() {
    if (!selected || busy) return;
    setBusy("import");
    setActionError("");
    try {
      const { session, importedMessages } = await api.importSession({ id: selected.id, workspace: destination });
      onImported(session, importedMessages);
    } catch (error) { setActionError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(undefined); }
  }

  return (
    <main className="session-import" aria-labelledby={headingId}
      onKeyDown={(event) => { if (event.key === "Escape" && !busy) { event.stopPropagation(); onBack(); } }}>
      <div className="session-import-top">
        <button type="button" className="session-import-back" disabled={Boolean(busy)} onClick={onBack}>
          <ArrowLeft size={15} /> Back to chat
        </button>
      </div>
      <div className="session-import-body">
        <header className="session-import-heading">
          <span className="session-import-heading-icon" aria-hidden="true"><History size={22} strokeWidth={1.6} /></span>
          <div>
            <h1 id={headingId}>Import a conversation</h1>
            <p>Pick a local agent chat and continue in Chorux.</p>
          </div>
        </header>
        <div className="session-import-grid">
          <section className="session-import-browser" aria-label="Local agent conversations"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") { event.preventDefault(); moveSelection(1); }
              else if (event.key === "ArrowUp") { event.preventDefault(); moveSelection(-1); }
              else if (event.key === "Enter" && selected && document.activeElement?.closest(".session-import-list")) {
                event.preventDefault();
                void importSelected();
              }
            }}>
            <div className="session-import-toolbar">
              <label className="session-import-search">
                <Search size={16} aria-hidden="true" />
                <input type="search" aria-label="Search conversations" placeholder="Search conversations or projects"
                  autoFocus value={query} disabled={Boolean(busy)} onChange={(event) => setQuery(event.target.value)} />
              </label>
              <button type="button" className="session-import-icon-button" onClick={() => setRefresh((value) => value + 1)}
                disabled={loading || Boolean(busy)} title="Refresh local chats" aria-label="Refresh local chats">
                <RefreshCw size={15} className={loading ? "spin" : undefined} />
              </button>
            </div>
            <div className="session-import-sources" role="group" aria-label="Agent source">
              <button type="button" aria-pressed={!provider} disabled={Boolean(busy)} onClick={() => setProvider(undefined)}>
                <span>All</span>
                {allConversations.length > 0 && <span className="session-import-count">{allConversations.length}</span>}
              </button>
              {catalog?.sources.map((source) => {
                const count = countsByProvider[source.provider] ?? 0;
                return (
                  <button key={source.provider} type="button" aria-pressed={source.provider === provider}
                    disabled={Boolean(busy)} onClick={() => setProvider(source.provider)}>
                    <span>{source.label}</span>
                    {count > 0 && <span className="session-import-count">{count}</span>}
                  </button>
                );
              })}
            </div>

            {catalogError && <div className="session-import-error" role="alert">{catalogError}</div>}
            {visible.length > 0 ? (
              <ul className="session-import-list">
                {visible.map((conversation) => (
                  <li key={conversation.id}>
                    <button type="button" aria-pressed={selectedId === conversation.id} disabled={Boolean(busy)} onClick={() => select(conversation)}>
                      <SourceIcon provider={conversation.provider} />
                      <span className="session-import-row-copy">
                        <strong>{conversation.title}</strong>
                        <small>{labelFor(conversation.provider, catalog)}{conversation.cwd ? ` · ${baseName(conversation.cwd)}` : ""}</small>
                      </span>
                      {dateIsKnown(conversation.updatedAt) && <time dateTime={new Date(conversation.updatedAt).toISOString()}
                        title={formatDateTime(conversation.updatedAt)}>{SHORT_DATE.format(conversation.updatedAt)}</time>}
                      <ChevronRight size={15} className="session-import-row-arrow" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="session-import-empty" role="status">
                {loading ? "Looking for local conversations…" : catalogError ? "Refresh to try again."
                  : provider && catalog?.sources.find((source) => source.provider === provider)?.available === false
                    ? `No local history found for ${labelFor(provider, catalog)}.`
                    : words.length ? "No conversations match your search." : "No saved conversations found."}
              </div>
            )}
          </section>
          <aside className="session-import-detail" aria-label="Conversation preview">
            {selected ? (
              <>
                <div className="session-import-preview-source"><SourceIcon provider={selected.provider} />{labelFor(selected.provider, catalog)}</div>
                <h2>{selected.title}</h2>
                {(selected.messageCount !== undefined || dateIsKnown(selected.updatedAt)) && (
                  <p className="session-import-preview-meta">
                    {[selected.messageCount === undefined ? null : `${selected.messageCount} message${selected.messageCount === 1 ? "" : "s"}`,
                      dateIsKnown(selected.updatedAt) ? formatDateTime(selected.updatedAt) : null].filter(Boolean).join(" · ")}
                  </p>
                )}
                <div className="session-import-destination">
                  <h3>Workspace folder</h3>
                  <div className="session-import-destination-value" title={folder ?? defaultWorkspace}>
                    <FolderOpen size={15} aria-hidden="true" />
                    <span>{folder ?? defaultWorkspace ?? "Chorux default workspace"}</span>
                    {destination && <button type="button" className="session-import-icon-button" title="Use the original workspace"
                      aria-label="Use the original workspace" disabled={Boolean(busy)} onClick={() => setDestination(undefined)}><X size={14} /></button>}
                  </div>
                  <button type="button" className="session-import-choose" disabled={Boolean(busy)} onClick={() => void pickFolder()}>
                    {busy === "folder" ? "Choosing…" : "Choose a different folder"}
                  </button>
                </div>
                {actionError && <div className="session-import-error" role="alert">{actionError}</div>}
                <button type="button" className="session-import-submit" disabled={Boolean(busy)} onClick={() => void importSelected()}>
                  {busy === "import" ? <>Importing… <Loader2 size={16} className="spin" /></> : <>Continue in Chorux <ArrowRight size={16} /></>}
                </button>
              </>
            ) : (
              <div className="session-import-detail-empty">
                <History size={22} strokeWidth={1.5} aria-hidden="true" />
                <p>Select a conversation to review its workspace and import it.</p>
              </div>
            )}
          </aside>
        </div>
      </div>
    </main>
  );
}
