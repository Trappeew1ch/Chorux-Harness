import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import {
  BookOpen, Brain, Check, ChevronDown, CircleHelp, Command, FileAudio, FileText, Film,
  FolderOpen, FolderTree, Image, Loader2, Map, Mic, Paperclip, Scissors, ArrowUp, ArrowUpDown,
  Square, Target, X,
} from "lucide-react";
import type { Attachment, ChatGptReasoning, CommandInfo, Effort, ModelConnection, ProjectStat, VoiceStatus } from "./types";
import { baseName, classNames } from "./util";
import { api, attachmentUrl } from "./api";
import { ReasoningControl } from "./ReasoningControl";
import { PermissionControl } from "./PermissionControl";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";

import type { ChatViews, ComposerDraft } from "./chat-view";

interface Props {
  chatViews: ChatViews;
  disabled?: boolean;
  sessionId?: string;
  agentName?: string;
  running: boolean;
  effort: Effort;
  commands: CommandInfo[];
  skills: Array<{ name: string; description: string }>;
  onExtensionsRequested: () => void;
  workspace?: string;
  workspaces: ProjectStat[];
  model?: string;
  models: string[];
  modelContexts?: Record<string, number>;
  connections?: ModelConnection[];
  connectionId?: string;
  onConnection: (id: string) => void;
  isChatGpt?: boolean;
  modelReasoning?: { levels: ChatGptReasoning[]; selected?: ChatGptReasoning };
  onModelReasoning: (level: ChatGptReasoning | null) => void;
  permissions: import("./types").PermissionMode;
  onPermissions: (mode: import("./types").PermissionMode) => void;
  providerLabel?: string;
  maxWorkers?: number;
  onNewSessionInFolder: (cwd: string) => Promise<void>;
  onModel: (model: string) => void;
  onRefreshModels: () => void;
  onEffort: (effort: Effort) => void;
  onSend: (payload: { text: string; attachments: Attachment[]; effort: Effort }) => Promise<void>;
  onQueue: (payload: { text: string; attachments: Attachment[]; effort: Effort }) => void;
  onStop: () => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
  pendingContext: { selector: string; text: string; color: string } | null;
  onClearContext: () => void;
  openSelectorSignal?: number;
}

const KIND_ICON = {
  image: Image, video: Film, folder: FolderTree, text: FileText,
  pdf: FileText, audio: FileAudio,
};

const COMMAND_ICONS: Record<string, ComponentType<{ size?: number }>> = {
  goal: Target,
  skill: BookOpen,
  effort: Brain,
  compact: Scissors,
  plan: Map,
  help: CircleHelp,
};

interface PaletteItem {
  key: string;
  label: string;
  description: string;
  insert: string;
  kind: "command" | "skill";
  Icon: ComponentType<{ size?: number }>;
}

async function walkEntry(entry: FileSystemEntry, prefix = ""): Promise<Array<{ file: File; path: string }>> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    return [{ file, path: prefix ? `${prefix}/${file.name}` : file.name }];
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const out: Array<{ file: File; path: string }> = [];
    const readBatch = (): Promise<FileSystemEntry[]> => new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
    let batch: FileSystemEntry[];
    do {
      batch = await readBatch();
      for (const child of batch) out.push(...await walkEntry(child, prefix ? `${prefix}/${entry.name}` : entry.name));
    } while (batch.length);
    return out;
  }
  return [];
}

export function Composer(props: Props) {
  const [, refreshDraft] = useState(0);
  const draftKey = props.sessionId ?? "";
  const readDraft = () => props.chatViews.draft(draftKey);
  const { text, attachments } = readDraft();
  function updateDraft(patch: Partial<ComposerDraft>) {
    const draft = { ...readDraft(), ...patch };
    props.chatViews.setDraft(draftKey, draft);
    refreshDraft((n) => n + 1);
  }
  function setText(next: string | ((value: string) => string)) {
    updateDraft({ text: typeof next === "function" ? next(readDraft().text) : next });
  }
  function setAttachments(next: Attachment[] | ((value: Attachment[]) => Attachment[])) {
    updateDraft({ attachments: typeof next === "function" ? next(readDraft().attachments) : next });
  }
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const imageRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [voiceLang, setVoiceLang] = useState(() => localStorage.getItem("chorux:voice-lang") ?? "");
  const [recording, setRecording] = useState(false);

  function fitTextarea(textarea: HTMLTextAreaElement) {
    const scrollTop = textarea.scrollTop;
    const followCaret = document.activeElement === textarea && textarea.selectionEnd === textarea.value.length;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
    textarea.scrollTop = followCaret ? textarea.scrollHeight : scrollTop;
  }

  useLayoutEffect(() => {
    if (taRef.current) fitTextarea(taRef.current);
  }, [text]);

  useLayoutEffect(() => {
    const textarea = taRef.current;
    if (!textarea || !textarea.parentElement) return;
    let lastWidth = textarea.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const width = textarea.getBoundingClientRect().width;
      if (width !== lastWidth) {
        lastWidth = width;
        fitTextarea(textarea);
      }
    });
    observer.observe(textarea.parentElement);
    return () => observer.disconnect();
  }, []);

  async function ensureVoiceSetup(): Promise<boolean> {
    try {
      const status = await api.voiceStatus();
      setVoiceStatus(status);
      if (!status.installed) { setVoiceOpen(true); return false; }
      if (!localStorage.getItem("chorux:voice-setup")) { setVoiceOpen(true); return false; }
      if (!status.running) await api.voiceStart().catch(() => undefined);
      return true;
    } catch {
      props.onToast("Voice input is unavailable.", "error");
      return false;
    }
  }

  async function toggleVoice() {
    if (recording) { void stopRecording(); return; }
    const ready = await ensureVoiceSetup();
    if (!ready) return;
    try {
      await api.voiceDictationStart();
      setRecording(true);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function stopRecording() {
    setRecording(false);
    setUploading(true);
    try {
      const res = await api.voiceDictationStop(voiceLang || undefined);
      const text = (res.text ?? "").trim();
      if (text) setText((t) => (t ? t + " " : "") + text);
      // No speech, a stop request that raced Hex's own hotkey, or no active
      // dictation are all normal outcomes: finish quietly.
    } catch {
      /* stopping is best-effort — Hex may have already ended the dictation */
    } finally { setUploading(false); }
  }

  const query = text.startsWith("/") ? text.slice(1) : null;
  const browsingExtensions = focused && query !== null;
  const { onExtensionsRequested } = props;
  useEffect(() => {
    if (browsingExtensions) onExtensionsRequested();
  }, [browsingExtensions, onExtensionsRequested]);

  const paletteItems = useMemo<PaletteItem[]>(() => {
    if (query === null) return [];
    const q = query.trim().toLowerCase();
    const skillPrefix = /^skill\s/i.test(query);
    if (skillPrefix) {
      const sub = query.slice(6).trim().toLowerCase();
      return props.skills
        .filter((sk) => !sub || sk.name.toLowerCase().includes(sub) || sk.description.toLowerCase().includes(sub))
        .slice(0, 8)
        .map((sk) => ({
          key: `skill:${sk.name}`, label: sk.name, description: sk.description || "Installed skill",
          insert: `/skill ${sk.name} `, kind: "skill" as const, Icon: BookOpen,
        }));
    }
    const items: PaletteItem[] = [];
    for (const c of props.commands) {
      if (!q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) {
        const insert = c.name.includes(" ") || c.name === "help" || c.name === "compact" ? `/${c.name}` : `/${c.name} `;
        items.push({
          key: `cmd:${c.name}`, label: `/${c.name}`, description: c.description,
          insert, kind: "command" as const, Icon: COMMAND_ICONS[c.name.split(" ")[0]] ?? Command,
        });
      }
    }
    if (!q) {
      for (const sk of props.skills.slice(0, 5)) {
        items.push({
          key: `skill:${sk.name}`, label: `/skill ${sk.name}`, description: sk.description || "Installed skill",
          insert: `/skill ${sk.name} `, kind: "skill" as const, Icon: BookOpen,
        });
      }
    }
    return items;
  }, [query, props.commands, props.skills]);

  const paletteOpen = Boolean(
    focused && query !== null && !paletteDismissed
    && (!query.includes(" ") || /^skill(\s|$)/i.test(query))
    && paletteItems.length > 0,
  );

  useEffect(() => { setPaletteIndex(0); }, [text]);

  function applyPalette(item: PaletteItem) {
    setText(item.insert);
    setPaletteDismissed(true);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(item.insert.length, item.insert.length); }
    });
  }

  const workspaceName = props.workspace ? baseName(props.workspace) : "Workspace";
  const workspaceLabel = workspaceName.length > 15 ? workspaceName.slice(0, 14) + "…" : workspaceName;

  async function finderFolder(title = "Choose workspace"): Promise<string | null> {
    try {
      const selected = await openFolderDialog({ directory: true, multiple: false, title });
      if (typeof selected === "string") return selected;
      if (selected === null) return null;
    } catch { /* Tauri IPC may be unavailable for the remote origin; use the sidecar dialog */ }
    try {
      const res = await api.chooseFolder();
      return res.cwd ?? null;
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  }

  async function newSessionViaFinder() {
    const selected = await finderFolder("New session folder");
    if (!selected) return;
    setWorkspaceBusy(true);
    try { await props.onNewSessionInFolder(selected); }
    finally { setWorkspaceBusy(false); }
  }

  async function uploadFiles(files: Array<{ file: File; path: string }>) {
    if (!props.sessionId || !files.length) return;
    setUploading(true);
    try {
      const added = await api.upload(props.sessionId, files);
      setAttachments((prev) => [...prev, ...added]);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setUploading(false); }
  }

  async function onDrop(event: React.DragEvent) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const items = Array.from(event.dataTransfer.items ?? []);
    const entries = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
    if (entries.length) {
      const collected: Array<{ file: File; path: string }> = [];
      for (const entry of entries) collected.push(...await walkEntry(entry));
      await uploadFiles(collected);
      return;
    }
    const files = Array.from(event.dataTransfer.files).map((file) => ({ file, path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name }));
    await uploadFiles(files);
  }

  async function onPaste(event: React.ClipboardEvent) {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    event.preventDefault();
    await uploadFiles(files.map((file) => ({ file, path: file.name })));
  }

  async function submit() {
    if (props.disabled) return;
    const contextPrefix = props.pendingContext
      ? `[Selected element in Live Preview: \`${props.pendingContext.selector}\`${props.pendingContext.text ? ` — "${props.pendingContext.text}"` : ""}]\n`
      : "";
    const loopControl = /^\/loop\s+(stop|status)$/i.test(text.trim());
    const payloadText = loopControl ? text.trim() : `${contextPrefix}${text}`.trim();
    if (!payloadText && !attachments.length) return;
    const payload = { text: payloadText, attachments, effort: props.effort };
    const previousText = text;
    const previousAttachments = attachments;
    setText("");
    setAttachments([]);
    props.onClearContext();
    try {
      // While the agent is running, Enter queues instead of injecting: the
      // queue stays visible above the composer until you send it explicitly.
      if (props.running && !loopControl) props.onQueue(payload);
      else await props.onSend(payload);
    } catch {
      const current = readDraft();
      updateDraft({
        text: [previousText, current.text].filter(Boolean).join("\n"),
        attachments: [...previousAttachments, ...current.attachments],
      });
    }
  }

  return (
    <div
      className={classNames("composer", dragging && "composer-drag")}
      onDragEnter={(e) => { e.preventDefault(); dragDepth.current++; setDragging(true); }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => { e.preventDefault(); dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); }}
      onDrop={onDrop}
    >
      {dragging && <div className="drop-overlay">Drop to attach</div>}

      {attachments.length > 0 && (
        <div className="attach-chips">
          {attachments.map((a) => {
            const Icon = KIND_ICON[a.kind] ?? FileText;
            const processing = a.kind === "video" && Boolean(a.meta?.processing);
            return (
              <div className="attach-chip" key={a.id} title={a.path ?? a.name}>
                {a.kind === "image" && a.path ? (
                  <>
                    <img className="attach-thumb" src={attachmentUrl(a.path)} alt={a.name} />
                    <img className="attach-full" src={attachmentUrl(a.path)} alt={a.name} />
                  </>
                ) : processing ? (
                  <Loader2 size={13} className="spin" />
                ) : (
                  <Icon size={13} />
                )}
                <span>{a.name.length > 38 ? a.name.slice(0, 36) + "…" : a.name}</span>
                {processing && <em className="attach-note">frames…</em>}
                <button onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))} aria-label="Remove attachment"><X size={11} /></button>
              </div>
            );
          })}
        </div>
      )}

      {props.pendingContext && (
        <div className="attach-chips">
          <div className="attach-chip inspect-chip">
            <span className="inspect-dot" style={{ background: props.pendingContext.color }} />
            <span>{props.pendingContext.selector}</span>
            <button onClick={props.onClearContext} aria-label="Remove selection"><X size={11} /></button>
          </div>
        </div>
      )}

      {paletteOpen && (
        <div className="command-palette">
          <div className="palette-head"><Command size={11} /> Commands & skills <span><ArrowUpDown size={9} /> Tab · Esc</span></div>
          {paletteItems.map((item, i) => (
            <button
              key={item.key}
              className={classNames("palette-item", i === paletteIndex && "active")}
              onMouseDown={(e) => { e.preventDefault(); applyPalette(item); }}
              onMouseEnter={() => setPaletteIndex(i)}
            >
              <item.Icon size={13} />
              <span className="palette-label">{item.label}</span>
              <span className="palette-desc">{item.description}</span>
              <span className="palette-kind">{item.kind}</span>
            </button>
          ))}
        </div>
      )}

      <textarea
        ref={taRef}
        aria-label={`Message ${props.agentName ?? "Chorux"}`}
        value={text}
        onChange={(e) => { setText(e.target.value); setPaletteDismissed(false); }}
        onPaste={onPaste}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        onKeyDown={(e) => {
          if (paletteOpen) {
            const commandText = query?.trim().toLowerCase();
            const exactSkill = /^skill\s+(\S+)/.exec(commandText ?? "")?.[1];
            const exactCommand = props.commands.some((command) => command.name === commandText)
              || props.skills.some((skill) => skill.name.toLowerCase() === exactSkill);
            if (e.key === "ArrowDown") { e.preventDefault(); setPaletteIndex((i) => (i + 1) % paletteItems.length); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setPaletteIndex((i) => (i - 1 + paletteItems.length) % paletteItems.length); return; }
            if (e.key === "Escape") { e.preventDefault(); setPaletteDismissed(true); return; }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !exactCommand)) {
              e.preventDefault();
              applyPalette(paletteItems[paletteIndex] ?? paletteItems[0]);
              return;
            }
          }
          if (e.key === "Escape" && recording) { e.preventDefault(); stopRecording(); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); }
          if (e.altKey && e.key.toLowerCase() === "w") {
            e.preventDefault();
            setText((t) => t.replace(/\s*\bultracode\b\s*/gi, " ").trim());
          }
        }}
        placeholder={props.running
          ? "Queue a message — Send now in the strip steers the running agent…"
          : "Describe a task, or type / for commands…"}
        rows={1}
        spellCheck={false}
      />

      <div className="composer-bar">
        <div className="composer-left">
          <div className="attach-wrap">
            <button className={classNames("bar-chip", attachOpen && "active")} title="Attach" onClick={(e) => { e.stopPropagation(); setAttachOpen((v) => !v); }} disabled={uploading}>
              <Paperclip size={14} />
            </button>
            {attachOpen && (
              <div className="attach-menu" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => { setAttachOpen(false); imageRef.current?.click(); }}>
                  <Image size={13} /> <span>Image</span>
                </button>
                <button onClick={() => { setAttachOpen(false); fileRef.current?.click(); }}>
                  <FileText size={13} /> <span>File</span>
                </button>
                <button onClick={async () => {
                  setAttachOpen(false);
                  const selected = await finderFolder("Attach folder");
                  if (selected && props.sessionId) {
                    try {
                      const attachment = await api.folderAttachment(props.sessionId, selected);
                      setAttachments((prev) => [...prev, attachment]);
                    } catch (err) {
                      props.onToast(err instanceof Error ? err.message : String(err), "error");
                    }
                  }
                }}>
                  <FolderOpen size={13} /> <span>Folder</span>
                </button>
              </div>
            )}
          </div>
          <button
            className="workspace-btn"
            onClick={() => void newSessionViaFinder()}
            disabled={workspaceBusy}
            title={(props.workspace ?? "Workspace") + " — fixed for this session · click to start a session in another folder"}
          >
            <FolderOpen size={13} />
            <span>{workspaceLabel}</span>
          </button>
          <PermissionControl mode={props.permissions} onChange={props.onPermissions} />
          <ReasoningControl
            sessionId={props.sessionId}
            model={props.model}
            models={props.models}
            modelContexts={props.modelContexts}
            effort={props.effort}
            providerLabel={props.providerLabel}
            maxWorkers={props.maxWorkers}
            onChangeModel={props.onModel}
            onChangeEffort={props.onEffort}
            onRefreshModels={props.onRefreshModels}
            connections={props.connections}
            connectionId={props.connectionId}
            onChangeConnection={props.onConnection}
            isChatGpt={props.isChatGpt}
            modelReasoning={props.modelReasoning}
            onModelReasoning={props.onModelReasoning}
            openSelectorSignal={props.openSelectorSignal}
          />
        </div>

        <div className="composer-right">
          {uploading && <span className="uploading"><Loader2 size={13} className="spin" /> ingesting…</span>}
          <button
            className={classNames("voice-btn", recording && "active")}
            onClick={() => void toggleVoice()}
            title={recording ? "Stop recording" : "Voice input (Hex, on-device)"}
          >
            {recording ? <Square size={10} fill="currentColor" /> : <Mic size={14} />}
          </button>
          {props.running ? (
            <>
              {(text.trim() || attachments.length > 0) && (
                <button
                  className="queue-btn"
                  title="Queue — stays here until you press Send now in the strip above"
                  onClick={() => {
                    const contextPrefix = props.pendingContext
                      ? `[Selected element in Live Preview: \`${props.pendingContext.selector}\`${props.pendingContext.text ? ` — "${props.pendingContext.text}"` : ""}]
`
                      : "";
                    const payloadText = `${contextPrefix}${text}`.trim();
                    if (!payloadText && !attachments.length) return;
                    props.onQueue({ text: payloadText, attachments, effort: props.effort });
                    setText("");
                    setAttachments([]);
                    props.onClearContext();
                  }}
                >
                  <ArrowUp size={14} /> Queue
                </button>
              )}
              <button className="stop-btn" onClick={props.onStop} title="Stop the agent" aria-label="Stop">
                <span className="stop-square" />
              </button>
            </>
          ) : (
            <button className="send-btn" onClick={() => void submit()} disabled={!text.trim() && !attachments.length} title="Send (Enter)" aria-label="Send message">
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>

      {voiceOpen && (
        <div className="ultra-modal-backdrop" onMouseDown={() => setVoiceOpen(false)}>
          <div className="ultra-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="ultra-modal-glow" />
            <div className="ultra-modal-eyebrow">Voice input · Hex</div>
            <h3>{voiceStatus?.installed ? "Set up dictation" : "Install Hex first"}</h3>
            {voiceStatus?.installed ? (
              <>
                <p>
                  Dictation runs fully on your device through Hex\'s local models. Pick the language you will speak;
                  you can change it any time with the mic button.
                </p>
                <div className="voice-setup-langs">
                  {(voiceStatus.languages?.length ? voiceStatus.languages : ["en", "ru"]).map((lang) => (
                    <button key={lang} className={classNames(voiceLang === lang && "active")} onClick={() => setVoiceLang(lang)}>
                      {lang}
                    </button>
                  ))}
                </div>
                <div className="ultra-modal-actions">
                  <button className="ghost" onClick={() => setVoiceOpen(false)}>Not now</button>
                  <button
                    className="ultra-modal-enable"
                    onClick={() => {
                      localStorage.setItem("chorux:voice-setup", "1");
                      if (voiceLang) localStorage.setItem("chorux:voice-lang", voiceLang);
                      setVoiceOpen(false);
                    }}
                  >
                    Enable voice input
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>
                  Voice input uses Hex — free, open-source, on-device dictation by the OpenCode team.
                  Install it, then come back:
                </p>
                <pre className="voice-setup-cmd">brew install --cask anomalyco/tap/hex</pre>
                <div className="ultra-modal-actions">
                  <button className="ghost" onClick={() => setVoiceOpen(false)}>Later</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <input
        ref={fileRef} type="file" multiple hidden
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []).map((file) => ({ file, path: file.name }));
          e.target.value = "";
          await uploadFiles(files);
        }}
      />
      <input
        ref={imageRef} type="file" accept="image/*" multiple hidden
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []).map((file) => ({ file, path: file.name }));
          e.target.value = "";
          await uploadFiles(files);
        }}
      />
    </div>
  );
}
