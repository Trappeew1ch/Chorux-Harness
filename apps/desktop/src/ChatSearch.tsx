import { useEffect, useRef, useState } from "react";
import { ChevronRight, FileText, MessageSquare, Search, X } from "lucide-react";
import { api } from "./api";
import type { Session } from "./types";
import { baseName } from "./util";

export interface PaletteAction {
  id: string;
  title: string;
  description: string;
  kind: "action" | "model";
  run: () => void;
}

interface Entry {
  id: string;
  title: string;
  description: string;
  category: "Chats" | "Messages" | "Files" | "Actions" | "Models";
  run: () => void;
}

export function ChatSearch({ sessions, actions, activeId, workspace, onFile, onClose, onSelect }: {
  sessions: Session[];
  actions: PaletteAction[];
  activeId?: string;
  workspace: "harness" | "bots";
  onFile: (path: string) => void;
  onClose: () => void;
  onSelect: (sessionId: string, messageId?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const callbacks = useRef({ onFile, onSelect });
  callbacks.current = { onFile, onSelect };
  const input = useRef<HTMLInputElement>(null);
  const activeItem = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [matches, setMatches] = useState<Entry[]>([]);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const trimmed = query.trimStart();
  const mode = trimmed.startsWith(">") ? "action" : trimmed.startsWith("@") ? "model" : trimmed.startsWith("#") ? "file" : "all";
  const filter = (mode === "all" ? trimmed : trimmed.slice(1)).trim().toLocaleLowerCase();
  const includes = (value: string) => filter.split(/\s+/).every((token) => value.toLocaleLowerCase().includes(token));
  const local: Entry[] = [];
  if (mode === "all") {
    local.push(...sessions
      .filter((session) => includes(session.title + " " + session.cwd + (session.status === "attention" ? " Needs input" : "")))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, filter ? 6 : 4)
      .map((session): Entry => ({ id: session.id, title: session.title, description: (session.status === "attention" ? "Needs input · " : "") + baseName(session.cwd), category: "Chats",
        run: () => onSelect(session.id) })));
  }
  if (mode !== "file") {
    local.push(...actions.filter((action) => (mode === "all" ? Boolean(filter) || action.kind === "action" : action.kind === mode)
        && includes(action.title + " " + action.description))
      .slice(0, mode === "all" ? 6 : 18)
      .map((item): Entry => ({ ...item, category: item.kind === "model" ? "Models" : "Actions" })));
  }
  const results = [...local, ...matches];
  const selectedIndex = Math.min(selected, results.length - 1);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    activeItem.current?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);
  useEffect(() => {
    setSelected(0);
    setMatches([]);
    setFailed(false);
    setPending(false);
    if (filter.length < 2 || (mode !== "all" && mode !== "file") || (mode === "file" && !activeId)) return;
    const abort = new AbortController();
    setPending(true);
    const timer = window.setTimeout(() => {
      const request = mode === "file" && activeId
        ? api.workspaceFiles(activeId, filter, abort.signal).then((files) => files.map((file): Entry => ({
            id: file.path, title: baseName(file.name), description: file.name, category: "Files", run: () => callbacks.current.onFile(file.path),
          })))
        : api.chatSearch(filter, abort.signal, workspace).then((messages) => messages.map((message): Entry => ({
            id: message.messageId, title: message.title, description: message.snippet, category: "Messages",
            run: () => callbacks.current.onSelect(message.sessionId, message.messageId),
          })));
      void request.then((entries) => {
        if (!abort.signal.aborted) { setMatches(entries); setPending(false); }
      }).catch(() => {
        if (!abort.signal.aborted) { setFailed(true); setPending(false); }
      });
    }, 140);
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [filter, mode, activeId, workspace]);

  const changeMode = (prefix: string) => {
    setQuery(prefix);
    input.current?.focus();
  };

  const execute = (entry: Entry) => {
    onClose();
    entry.run();
  };

  return (
    <dialog ref={dialog} className="chat-search command-palette-dialog" aria-label="Command palette"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="chat-search-input">
        <Search size={18} />
        <input ref={input} autoFocus aria-label="Search or run a command" placeholder={mode === "file" ? "Search project files" : "Search or run a command"}
          value={query} onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const direction = event.key === "ArrowDown" ? 1 : -1;
              setSelected(Math.max(0, Math.min(results.length - 1, selectedIndex + direction)));
            }
            if (event.key === "Enter" && results[selectedIndex]) {
              event.preventDefault();
              execute(results[selectedIndex]);
            }
          }} />
        <button className="icon-btn" aria-label="Close palette" onClick={onClose}><X size={16} /></button>
      </div>
      <nav className="palette-modes" aria-label="Search categories">
        <button aria-current={mode === "all" ? "page" : undefined} onClick={() => changeMode("")}>All</button>
        <button aria-current={mode === "action" ? "page" : undefined} onClick={() => changeMode("> ")}>Actions <kbd>&gt;</kbd></button>
        <button aria-current={mode === "model" ? "page" : undefined} onClick={() => changeMode("@ ")}>Models <kbd>@</kbd></button>
        <button aria-current={mode === "file" ? "page" : undefined} onClick={() => changeMode("# ")}>Files <kbd>#</kbd></button>
      </nav>
      <div className="chat-search-results">
        {results.map((result, index) => {
          const Icon = result.category === "Files" ? FileText : ["Chats", "Messages"].includes(result.category) ? MessageSquare : ChevronRight;
          return (
            <button key={result.category + ":" + result.id} ref={index === selectedIndex ? activeItem : undefined}
              className={index === selectedIndex ? "active" : ""} onMouseMove={() => setSelected(index)} onClick={() => execute(result)}>
              <Icon size={15} aria-hidden="true" />
              <span><strong>{result.title}</strong><small>{result.description}</small></span>
              <em>{result.category}</em>
            </button>
          );
        })}
        {(pending || failed || !results.length) && <p role="status">
          {pending ? "Searching…" : failed ? "Search is unavailable. Try again." : mode === "file" && !activeId ? "Open a chat to search its project." : mode === "file" && filter.length < 2 ? "Type a filename or path." : "No matches"}
        </p>}
      </div>
      <footer className="palette-footer"><span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span><span><kbd>↵</kbd> Open</span><span><kbd>Esc</kbd> Close</span></footer>
    </dialog>
  );
}
