import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Clipboard, Copy, ExternalLink, FolderOpen, Pencil, RefreshCw, Save, X } from "lucide-react";
import { remoteMediaType, type CanvasPreviewTab } from "./canvas-tabs";
import { api, fetchText, fileRawUrl } from "./api";
import { Markdown } from "./Markdown";
import { WordPreview } from "./WordPreview";
import { normalizeSyntaxLanguage, renderHighlightedLine } from "./syntax";
import type { FileView } from "./types";
import { classNames, copyText } from "./util";

const MAX_EDITABLE_BYTES = 500 * 1024;

type Cell = string | number | boolean | Date | null;
type Sheet = { name: string; rows: Cell[][]; clipped: boolean };

function delimitedSheet(content: string, delimiter: string): Sheet {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let clipped = false;
  const source = content.replace(/^\uFEFF/, "");
  const addCell = () => {
    if (row.length < 60) row.push(cell);
    else clipped = true;
    cell = "";
  };
  const addRow = () => {
    addCell();
    rows.push(row);
    row = [];
  };
  for (let index = 0; index < source.length; index++) {
    if (rows.length >= 250) { clipped = true; break; }
    const character = source[index];
    if (character === '"' && (quoted || !cell)) {
      if (quoted && source[index + 1] === '"') { cell += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && character === delimiter) {
      addCell();
    } else if (!quoted && (character === "\n" || character === "\r")) {
      if (character === "\r" && source[index + 1] === "\n") index++;
      addRow();
    } else {
      cell += character;
    }
  }
  if (rows.length < 250 && (cell || row.length)) addRow();
  return { name: "Table", rows, clipped };
}

function columnLetter(index: number): string {
  return (index >= 26 ? String.fromCharCode(64 + Math.floor(index / 26)) : "") + String.fromCharCode(65 + index % 26);
}

function SheetGrid({ sheets }: { sheets: Sheet[] }) {
  const [selected, setSelected] = useState(0);
  const current = sheets[selected] ?? sheets[0];
  const width = Math.max(1, ...(current?.rows.map((row) => row.length) ?? []));
  if (!current?.rows.length && sheets.length < 2) return <p className="canvas-empty">This sheet is empty.</p>;
  return (
    <>
      {sheets.length > 1 && (
        <div className="preview-sheet-tabs" aria-label="Workbook sheets">
          {sheets.map((sheet, index) => (
            <button key={sheet.name} aria-pressed={index === selected} onClick={() => setSelected(index)}>{sheet.name}</button>
          ))}
        </div>
      )}
      {current?.clipped && <p className="preview-clip-note">Showing the first 250 rows and 60 columns.</p>}
      <div className="preview-table-scroll">
        <table className="preview-table" aria-label={current?.name}>
          <thead>
            <tr>
              <th scope="col">#</th>
              {Array.from({ length: width }, (_, index) => <th scope="col" key={index}>{columnLetter(index)}</th>)}
            </tr>
          </thead>
          <tbody>
            {current?.rows.map((row, index) => (
              <tr key={index}>
                <th scope="row">{index + 1}</th>
                {Array.from({ length: width }, (_, column) => {
                  const value = row[column];
                  const text = value instanceof Date ? String(value) : String(value ?? "");
                  return <td key={column} title={text}>{text}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Workbook({ url }: { url: string }) {
  const [sheets, setSheets] = useState<Sheet[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    const worker = new Worker(new URL("./canvas-sheet-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<{ sheets?: Sheet[]; error?: string }>) => {
      if (data.sheets) setSheets(data.sheets);
      else setError(data.error ?? "Workbook unavailable.");
      worker.terminate();
    };
    worker.onerror = () => { setError("Workbook unavailable."); worker.terminate(); };
    void fetch(url, { signal: abort.signal }).then(async (response) => {
      if (!response.ok) throw new Error("Workbook unavailable or too large.");
      const bytes = await response.arrayBuffer();
      if (!abort.signal.aborted) worker.postMessage(bytes, [bytes]);
    }).catch((reason) => { if (!abort.signal.aborted) setError(String(reason.message ?? reason)); });
    return () => { abort.abort(); worker.terminate(); };
  }, [url]);
  return sheets ? <SheetGrid sheets={sheets} /> : <p className="canvas-empty" role="status">{error || "Loading workbook…"}</p>;
}

export interface CanvasFileProps {
  tab?: Extract<CanvasPreviewTab, { kind: "file" }>;
  path?: string;
  remote?: boolean;
  mediaType?: string;
  sessionId?: string;
  onLink?: (link: string) => void;
  onOpenFile?: (path: string) => void;
  onSaved?: (path: string) => void;
}

export function CanvasFile(props: CanvasFileProps) {
  const rawPath = props.tab?.path ?? props.path ?? "";
  const isRemote = Boolean(props.tab?.remote ?? props.remote);
  const explicitMediaType = props.tab?.mediaType ?? props.mediaType;
  const sessionId = props.sessionId;
  const onLink = props.onLink ?? props.onOpenFile ?? (() => {});

  const documentType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const workbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const remotePath = useMemo(() => {
    if (!isRemote) return "";
    try { return new URL(rawPath).pathname; } catch { return ""; }
  }, [isRemote, rawPath]);
  const remoteType = isRemote
    ? explicitMediaType ?? remoteMediaType(remotePath) ?? (/\.docx$/i.test(remotePath) ? documentType : /\.xlsx$/i.test(remotePath) ? workbookType : undefined)
    : undefined;
  const [localView, setView] = useState<FileView>();
  const directMedia = Boolean(remoteType && (/^(?:image\/|video\/|audio\/)/.test(remoteType)
    || ["application/pdf", documentType, workbookType].includes(remoteType)));
  const view = directMedia ? { path: rawPath, size: 0, mediaType: remoteType } : localView;
  const [error, setError] = useState("");
  const [matches, setMatches] = useState<Array<{ path: string; name: string }>>([]);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [mediaError, setMediaError] = useState(false);

  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [statusLabel, setStatusLabel] = useState("");
  const statusTimer = useRef<number | null>(null);

  function flashStatus(label: string) {
    setStatusLabel(label);
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => {
      setStatusLabel("");
      statusTimer.current = null;
    }, 1600);
  }

  useEffect(() => () => {
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
  }, []);

  useEffect(() => {
    setSelectedPath(undefined);
    setEditing(false);
    setDraftContent("");
    setSaveError("");
  }, [rawPath]);

  useEffect(() => {
    if (!rawPath) {
      setView(undefined);
      return;
    }
    if (directMedia) { setMediaError(false); return; }
    const abort = new AbortController();
    setMediaError(false);
    setError("");
    setMatches([]);
    const load = isRemote
      ? fetchText(rawPath).then((doc) => ({ path: doc.url, content: doc.content, size: doc.content.length, truncated: doc.truncated }))
      : api.file(selectedPath ?? rawPath, sessionId).catch(async (reason) => {
        if (!sessionId || selectedPath || /[/\\]/.test(rawPath)) throw reason;
        const candidates = (await api.workspaceFiles(sessionId, rawPath, abort.signal))
          .filter((file) => file.name.split("/").at(-1)?.toLowerCase() === rawPath.toLowerCase());
        if (candidates.length === 1) return api.file(candidates[0].path, sessionId);
        if (!candidates.length) throw reason;
        if (!abort.signal.aborted) { setView(undefined); setMatches(candidates); }
        return undefined;
      });
    void load.then((file) => {
      if (!abort.signal.aborted && file) {
        setView(file);
        setEditing(false);
        setSaveError("");
      }
    }, (reason) => {
      if (!abort.signal.aborted) { setView(undefined); setError(String(reason.message ?? reason)); }
    });
    return () => abort.abort();
  }, [rawPath, isRemote, sessionId, revision, directMedia, selectedPath]);

  const path = view?.path ?? rawPath;
  const extension = path.split(/[?#]/, 1)[0].split(".").at(-1)?.toLowerCase();
  const url = directMedia ? path : fileRawUrl(path, sessionId) + "&rev=" + revision;
  const type = view?.mediaType ?? "";
  const content = view?.content ?? "";
  const syntaxLang = normalizeSyntaxLanguage(path);

  const isSpecialBinaryExt = extension === "xlsx" || extension === "docx" || type === workbookType || type === documentType || type === "application/pdf";
  const isMedia = type.startsWith("image/") || type.startsWith("video/") || type.startsWith("audio/");
  const canEdit = Boolean(
    sessionId
    && !isRemote
    && view
    && !view.isBinary
    && !view.tooLarge
    && !view.truncated
    && !isMedia
    && !isSpecialBinaryExt
    && (view.size ?? content.length) <= MAX_EDITABLE_BYTES,
  );
  const dirty = editing && draftContent !== content;

  const codeLines = useMemo(() => content.split("\n"), [content]);
  const highlightedLines = useMemo(
    () => codeLines.map((line) => (line ? renderHighlightedLine(line, path) : "")),
    [codeLines, path],
  );

  const onDocumentLink = (link: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|~)/i.test(link)) return onLink(link);
    if (isRemote) return onLink(new URL(link, path).href);
    onLink(path.slice(0, path.lastIndexOf("/") + 1) + link);
  };

  async function saveEdit() {
    if (!sessionId || !canEdit || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files/write`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, content: draftContent }),
      });
      const text = await res.text();
      let parsed: { error?: string; detail?: string } | null = null;
      try { parsed = text ? JSON.parse(text) as { error?: string; detail?: string } : null; } catch { /* ignore */ }
      if (!res.ok) {
        throw new Error(parsed?.error ?? parsed?.detail ?? `Failed to save (${res.status})`);
      }
      setView((prev) => (prev ? { ...prev, content: draftContent, size: draftContent.length } : prev));
      setEditing(false);
      flashStatus("Saved");
      props.onSaved?.(path);
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="file-panel canvas-artifact">
      <div className="file-head">
        <span className="file-path" title={path}>{path}</span>
        {syntaxLang !== "text" && <span className="file-lang-badge">{syntaxLang}</span>}
        {dirty && <span className="file-dirty-badge">Unsaved</span>}
        {statusLabel && <span role="status" className="preview-copy-status">{statusLabel}</span>}
        {canEdit && !editing && (
          <button
            type="button"
            className="ghost-mini file-edit-btn"
            title="Edit file inline"
            onClick={() => {
              setDraftContent(content);
              setSaveError("");
              setEditing(true);
            }}
          >
            <Pencil size={12} /> Edit
          </button>
        )}
        {editing && (
          <>
            <button
              type="button"
              className="primary-mini file-save-btn"
              disabled={saving || !dirty}
              title="Save changes (⌘S / Ctrl+S)"
              onClick={() => void saveEdit()}
            >
              <Save size={12} /> {saving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="ghost-mini file-cancel-btn"
              disabled={saving}
              title="Discard edits"
              onClick={() => {
                setEditing(false);
                setDraftContent("");
                setSaveError("");
              }}
            >
              <X size={12} /> Cancel
            </button>
          </>
        )}
        <button
          type="button"
          className="icon-btn"
          title="Reload file"
          aria-label="Reload file"
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Copy path"
          aria-label="Copy path"
          onClick={() => void copyText(path).then((ok) => ok && flashStatus("Path copied"))}
        >
          <Copy size={13} />
        </button>
        {content && (
          <button
            type="button"
            className="icon-btn"
            title="Copy file content"
            aria-label="Copy file content"
            onClick={() => void copyText(editing ? draftContent : content).then((ok) => ok && flashStatus("Copied"))}
          >
            {statusLabel === "Copied" ? <Check size={13} /> : <Clipboard size={13} />}
          </button>
        )}
        {isRemote ? (
          <a className="icon-btn" href={rawPath} title="Open source" target="_blank" rel="noreferrer"><ExternalLink size={13} /></a>
        ) : (
          <button
            type="button"
            className="icon-btn"
            title="Show in file manager"
            aria-label="Show in file manager"
            onClick={() => void api.reveal(path).catch((reason) => setError(String(reason.message ?? reason)))}
          >
            <FolderOpen size={14} />
          </button>
        )}
      </div>

      {saveError && <p className="file-save-error" role="alert">{saveError}</p>}
      {error && <p className="canvas-empty" role="status">{error}</p>}
      {matches.length > 0 && (
        <div className="artifact-matches">
          <p>Several files have this name</p>
          {matches.map((match) => (
            <button className="ghost-mini" key={match.path} onClick={() => setSelectedPath(match.path)}>{match.name}</button>
          ))}
        </div>
      )}
      {!view && !error && !matches.length && <p className="canvas-empty" role="status">Loading file…</p>}

      {view && editing ? (
        <div className="file-editor-wrap">
          <textarea
            className="file-editor"
            aria-label={`Editing ${path}`}
            value={draftContent}
            spellCheck={false}
            onChange={(e) => setDraftContent(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (dirty && !saving) void saveEdit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditing(false);
                setDraftContent("");
                setSaveError("");
              }
            }}
          />
          <div className="file-editor-foot">
            <span>{draftContent.split("\n").length} lines · {(new TextEncoder().encode(draftContent).length / 1024).toFixed(1)} KB</span>
            <span>⌘S / Ctrl+S to save · Esc to cancel</span>
          </div>
        </div>
      ) : view && (
        mediaError ? <p className="canvas-empty" role="status">This media could not be played or loaded.</p>
          : type.startsWith("image/") ? <div className="file-image-wrap"><img key={revision} className="file-image" src={url} alt={path} onError={() => setMediaError(true)} /></div>
          : type.startsWith("video/") ? <div className="preview-media"><video key={revision} src={url} controls playsInline preload="metadata" onError={() => setMediaError(true)} /></div>
          : type.startsWith("audio/") ? <div className="preview-media"><audio key={revision} src={url} controls preload="metadata" onError={() => setMediaError(true)} /></div>
          : type === "application/pdf" ? <iframe key={revision} className="preview-document-frame" src={url} title="PDF preview" sandbox={isRemote ? "allow-scripts" : undefined} />
          : extension === "xlsx" || type === workbookType ? <Workbook key={url} url={url} />
          : extension === "docx" || type === documentType ? <WordPreview key={url} url={url} />
          : view.tooLarge ? <p className="canvas-empty">This file is too large for inline text preview.</p>
          : extension === "html" || extension === "htm" ? (
            <iframe
              className="preview-document-frame"
              sandbox=""
              title="HTML document"
              srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">${content}`}
            />
          )
          : extension === "csv" || extension === "tsv" ? <SheetGrid sheets={[delimitedSheet(content, extension === "tsv" ? "\t" : ",")]} />
          : extension === "md" || extension === "markdown" || isRemote ? <div className="file-doc"><Markdown text={content} onLink={onDocumentLink} /></div>
          : view.isBinary ? <p className="canvas-empty">This file type has no inline preview. Open it from its folder.</p>
          : (
            <div className="file-body file-code" role="region" aria-label={`Source of ${path}`}>
              {highlightedLines.map((nodes, idx) => (
                <div key={idx} className="file-code-line">
                  <span className="file-line-num" aria-hidden="true">{idx + 1}</span>
                  <span className="file-line-code">{nodes || " "}</span>
                </div>
              ))}
            </div>
          )
      )}
      {view?.truncated && <p className="preview-clip-note">Preview shortened. Open the original to see the rest.</p>}
    </div>
  );
}
