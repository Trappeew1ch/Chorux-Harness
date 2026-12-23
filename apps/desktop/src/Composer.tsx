import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle, BookOpen, Brain, Check, ChevronDown, CircleHelp, Code2, Command, Eye, FileAudio, FileText, Film,
  FolderOpen, FolderTree, GitBranch, Hash, History, Image, Loader2, Map, Maximize2, Mic, Minimize2, Paperclip, Pencil, Scissors, ArrowUp, ArrowUpDown,
  Square, Target, Terminal, X,
} from "lucide-react";
import { IconArrowSend, IconMicClean, IconPaperclipClean } from "./ChoruxIcons";
import type { Attachment, ChatGptReasoning, CommandInfo, Effort, ModelConnection, PermissionMode, ProjectStat, VoiceStatus } from "./types";
import { baseName, classNames, fitTextareaHeight } from "./util";
import { api, attachmentUrl } from "./api";
import { filesFromDataTransfer } from "./attachments";
import { startWebAudioRecorder, type WebAudioRecorderHandle } from "./voice-vad";
import { Markdown } from "./Markdown";
import { ReasoningControl } from "./ReasoningControl";
import { DirectorControl, storedDirector, storeDirector } from "./Orchestrator";
import { PermissionControl } from "./PermissionControl";
import { chooseWorkspaceFolder } from "./workspace-folder";

import type { ChatViews, ComposerDraft } from "./chat-view";

interface Props {
  chatViews: ChatViews;
  disabled?: boolean;
  sessionId?: string;
  draftKey: string;
  resolveSessionId: () => Promise<string>;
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
  onOpenSessionImport: () => void;
  onModel: (model: string) => void;
  onRefreshModels: () => Promise<void> | void;
  onEffort: (effort: Effort) => void;
  onSend: (payload: { orchestration?: import("@chorux/core").Orchestration; text: string; attachments: Attachment[]; effort: Effort }) => Promise<void>;
  onQueue: (payload: { orchestration?: import("@chorux/core").Orchestration; text: string; attachments: Attachment[]; effort: Effort }) => void;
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

const PERMISSION_CYCLE: PermissionMode[] = ["readonly", "ask", "auto", "yolo"];
const PERMISSION_LABELS: Record<PermissionMode, string> = {
  readonly: "Plan (read-only)",
  ask: "Ask",
  auto: "Balanced (Auto)",
  yolo: "Full access",
};

interface MentionItem {
  key: string;
  label: string;
  description: string;
  insert: string;
  kind: "file" | "context" | "skill";
}

function loadPromptHistory(): string[] {
  try {
    const raw = localStorage.getItem("chorux:prompt-history:v1");
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(-50) : [];
  } catch { return []; }
}

function savePromptHistoryEntry(entry: string): string[] {
  const trimmed = entry.trim();
  const prev = loadPromptHistory();
  if (!trimmed || prev[prev.length - 1] === trimmed) return prev;
  const next = [...prev, trimmed].slice(-50);
  try { localStorage.setItem("chorux:prompt-history:v1", JSON.stringify(next)); } catch { /* noop */ }
  return next;
}

interface PaletteItem {
  key: string;
  label: string;
  description: string;
  insert: string;
  kind: "command" | "skill";
  Icon: ComponentType<{ size?: number }>;
}

export function Composer(props: Props) {
  const [director, setDirector] = useState(() => storedDirector(props.sessionId));
  const [, refreshDraft] = useState(0);
  const draftKey = props.sessionId ?? props.draftKey;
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
  const [caret, setCaret] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);
  const workspaceButtonRef = useRef<HTMLButtonElement>(null);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const imageRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [voiceLang, setVoiceLang] = useState(() => localStorage.getItem("chorux:voice-lang") ?? "");
  const [expandedOpen, setExpandedOpen] = useState(false);
  const [expandedTab, setExpandedTab] = useState<"write" | "preview">("write");
  const expandedTaRef = useRef<HTMLTextAreaElement>(null);
  const [inlineBash, setInlineBash] = useState<{
    running?: boolean;
    command: string;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    durationMs?: number;
  } | null>(null);
  const [mentionPaths, setMentionPaths] = useState<string[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [historyItems, setHistoryItems] = useState<string[]>(() => loadPromptHistory());
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const historyDraftRef = useRef<string>("");
  const [recording, setRecording] = useState(false);
  const [diagSummary, setDiagSummary] = useState<{ errors: number; warnings: number; topFile?: string } | null>(null);

  useEffect(() => {
    const sid = props.sessionId;
    if (!sid || props.running) return;
    let cancelled = false;
    void api.diagnostics(sid).then((res) => {
      if (!cancelled) setDiagSummary(res);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [props.sessionId, props.running]);

  function fitTextarea(textarea: HTMLTextAreaElement) {
    fitTextareaHeight(textarea);
  }

  useLayoutEffect(() => {
    if (taRef.current) fitTextarea(taRef.current);
  }, [text]);

  useLayoutEffect(() => {
    const textarea = taRef.current;
    if (!textarea || !textarea.parentElement) return;
    let lastWidth = textarea.getBoundingClientRect().width;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      const width = textarea.getBoundingClientRect().width;
      if (width === lastWidth) return;
      lastWidth = width;
      // Resize the textarea outside the observer callback; mutating layout
      // here triggers another resize and Chrome flags an observer loop.
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        fitTextarea(textarea);
      });
    });
    observer.observe(textarea.parentElement);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const recorderRef = useRef<WebAudioRecorderHandle | null>(null);
  const usingWebAudioRef = useRef(false);

  useEffect(() => () => {
    recorderRef.current?.abort();
    recorderRef.current = null;
  }, []);

  async function ensureVoiceSetup(): Promise<"hex" | "webaudio" | false> {
    try {
      const status = await api.voiceStatus();
      setVoiceStatus(status);
      if (status.installed) {
        if (!localStorage.getItem("chorux:voice-setup")) { setVoiceOpen(true); return false; }
        if (!status.running) await api.voiceStart().catch(() => undefined);
        return "hex";
      }
      if (status.fallbackAvailable && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function") return "webaudio";
      setVoiceOpen(true);
      return false;
    } catch {
      props.onToast("Voice input is unavailable.", "error");
      return false;
    }
  }

  async function toggleVoice() {
    if (recording) { void stopRecording(); return; }
    const mode = await ensureVoiceSetup();
    if (!mode) return;
    if (mode === "webaudio") {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recorderRef.current = startWebAudioRecorder(stream);
        usingWebAudioRef.current = true;
        setRecording(true);
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : String(err), "error");
      }
      return;
    }
    try {
      usingWebAudioRef.current = false;
      await api.voiceDictationStart();
      setRecording(true);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function stopRecording() {
    setRecording(false);
    setUploading(true);
    if (usingWebAudioRef.current && recorderRef.current) {
      const handle = recorderRef.current;
      recorderRef.current = null;
      usingWebAudioRef.current = false;
      try {
        const { blob, hadSpeech } = await handle.stop();
        if (!hadSpeech) return;
        const res = await api.voiceTranscribe(blob, voiceLang || undefined);
        const transcript = (res.text ?? "").trim();
        if (transcript) setText((t) => (t ? t + " " : "") + transcript);
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setUploading(false);
      }
      return;
    }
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

  const slashMatch = useMemo(() => {
    const pos = caret === null ? text.length : Math.min(caret, text.length);
    const before = text.slice(0, pos);
    const m = /(?:^|\s)(\/(?:skill\s+[^\s]*|[^\s]*))$/i.exec(before);
    if (!m) return null;
    const token = m[1];
    const start = before.length - token.length;
    return { raw: token.slice(1), start, end: pos };
  }, [text, caret]);
  const query = slashMatch?.raw ?? null;
  const browsingExtensions = focused && slashMatch !== null;
  const { onExtensionsRequested } = props;
  useEffect(() => {
    if (browsingExtensions) onExtensionsRequested();
  }, [browsingExtensions, onExtensionsRequested]);

  const paletteItems = useMemo<PaletteItem[]>(() => {
    if (!slashMatch) return [];
    const raw = slashMatch.raw;
    const skillPrefix = /^skill(?:\s+|$)/i.test(raw);
    const q = (skillPrefix ? raw.replace(/^skill\s*/i, "") : raw).trim().toLowerCase();
    const items: PaletteItem[] = [];
    if (!skillPrefix && slashMatch.start === 0) {
      for (const c of props.commands) {
        if (!q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)) {
          const insert = c.name.includes(" ") || c.name === "help" || c.name === "compact" ? `/${c.name}` : `/${c.name} `;
          items.push({
            key: `cmd:${c.name}`, label: `/${c.name}`, description: c.description,
            insert, kind: "command" as const, Icon: COMMAND_ICONS[c.name.split(" ")[0]] ?? Command,
          });
        }
      }
    }
    const matchingSkills = props.skills.filter(
      (sk) => !q || sk.name.toLowerCase().includes(q) || sk.description.toLowerCase().includes(q),
    );
    for (const sk of matchingSkills.slice(0, q ? 15 : 8)) {
      items.push({
        key: `skill:${sk.name}`, label: `/${sk.name}`, description: sk.description || "Installed skill",
        insert: `/${sk.name} `, kind: "skill" as const, Icon: BookOpen,
      });
    }
    return items;
  }, [slashMatch, props.commands, props.skills]);

  const paletteOpen = Boolean(
    focused && slashMatch !== null && !paletteDismissed && paletteItems.length > 0,
  );

  // @ mention trigger at end of input or before cursor
  const mentionMatch = useMemo(() => {
    if (paletteOpen) return null;
    const m = /(?:^|\s)@([^\s@]*)$/.exec(text);
    return m ? { query: m[1], fullLen: m[1].length + 1 } : null;
  }, [text, paletteOpen]);

  useEffect(() => {
    const q = mentionMatch?.query.trim();
    if (!props.sessionId || mentionMatch === null || !q || q.length < 2) {
      setMentionPaths([]);
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      api.workspaceFiles(props.sessionId!, q, ac.signal)
        .then((entries) => {
          if (ac.signal.aborted || !Array.isArray(entries)) return;
          const mapped = entries
            .map((entry) => (typeof entry === "string" ? entry : entry?.path))
            .filter((p): p is string => typeof p === "string" && p.length > 0)
            .slice(0, 10);
          setMentionPaths(mapped);
        })
        .catch(() => {});
    }, 90);
    return () => { ac.abort(); window.clearTimeout(timer); };
  }, [mentionMatch?.query, props.sessionId]);

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch.query.toLowerCase();
    const out: MentionItem[] = [
      { key: "ctx:diff", label: "@diff", description: "Include current git diff & changed files", insert: "@diff ", kind: "context" },
      { key: "ctx:console", label: "@console", description: "Include recent Preview console/network errors", insert: "@console ", kind: "context" },
      { key: "ctx:folder", label: "@folder", description: "Pick and attach a folder map", insert: "__PICK_FOLDER__", kind: "context" },
    ];
    for (const sk of props.skills.slice(0, 8)) {
      out.push({ key: `skill:${sk.name}`, label: `@skill:${sk.name}`, description: sk.description || "Invoke skill", insert: `/${sk.name} `, kind: "skill" });
    }
    for (const p of mentionPaths) {
      out.push({ key: `file:${p}`, label: `@${p}`, description: "Workspace file", insert: `@${p} `, kind: "file" });
    }
    return out.filter((item) => !q || item.label.toLowerCase().includes(q) || item.description.toLowerCase().includes(q));
  }, [mentionMatch, mentionPaths, props.skills]);

  const mentionOpen = Boolean(focused && mentionMatch !== null && !mentionDismissed && mentionItems.length > 0);
  useEffect(() => { setMentionIndex(0); }, [mentionMatch?.query]);

  function applyMention(item: MentionItem) {
    if (!mentionMatch) return;
    if (item.insert === "__PICK_FOLDER__") {
      setMentionDismissed(true);
      void finderFolder("Attach folder").then((folder) => {
        if (!folder) return;
        void props.resolveSessionId().then((id) => api.folderAttachment(id, folder))
          .then((att) => setAttachments((prev) => [...prev, att]))
          .catch((err) => props.onToast(err instanceof Error ? err.message : String(err), "error"));
      });
      return;
    }
    const base = text.slice(0, text.length - mentionMatch.fullLen);
    const next = `${base}${item.insert}`;
    setText(next);
    setCaret(next.length);
    setMentionDismissed(true);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(next.length, next.length); }
    });
  }

  useEffect(() => { setPaletteIndex(0); }, [text]);

  function applyPalette(item: PaletteItem) {
    if (!slashMatch) {
      setText(item.insert);
      setCaret(item.insert.length);
      setPaletteDismissed(true);
      requestAnimationFrame(() => {
        const ta = taRef.current;
        if (ta) { ta.focus(); ta.setSelectionRange(item.insert.length, item.insert.length); }
      });
      return;
    }
    const before = text.slice(0, slashMatch.start);
    const after = text.slice(slashMatch.end);
    const next = `${before}${item.insert}${after}`;
    const nextCaret = before.length + item.insert.length;
    setText(next);
    setCaret(nextCaret);
    setPaletteDismissed(true);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(nextCaret, nextCaret); }
    });
  }

  const workspaceName = props.workspace ? baseName(props.workspace) : "Workspace";
  const workspaceLabel = workspaceName.length > 15 ? workspaceName.slice(0, 14) + "…" : workspaceName;

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !workspaceMenuRef.current?.contains(event.target)) setWorkspaceMenuOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [workspaceMenuOpen]);

  async function finderFolder(title: string): Promise<string | null> {
    try { return await chooseWorkspaceFolder(title); }
    catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    }
  }

  async function newSessionViaFinder() {
    setWorkspaceMenuOpen(false);
    setWorkspaceBusy(true);
    try {
      const selected = await finderFolder("New session folder");
      if (selected) await props.onNewSessionInFolder(selected);
    } catch { /* App reports session creation errors. */ }
    finally { setWorkspaceBusy(false); }
  }

  async function uploadFiles(files: Array<{ file: File; path: string }>) {
    if (!files.length) return;
    setUploading(true);
    try {
      const added = await api.upload(await props.resolveSessionId(), files);
      setAttachments((prev) => [...prev, ...added]);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setUploading(false); }
  }

  async function onDrop(event: React.DragEvent) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    await uploadFiles(await filesFromDataTransfer(event.dataTransfer));
  }

  async function onPaste(event: React.ClipboardEvent) {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    event.preventDefault();
    await uploadFiles(files.map((file) => ({ file, path: file.name })));
  }

  async function submit() {
    if (props.disabled || uploading) return;
    const raw = text.trim();

    // `! <cmd>` runs directly inside the workspace shell without invoking the LLM
    if (raw.startsWith("!") && raw.slice(1).trim()) {
      const command = raw.slice(1).trim();
      setHistoryItems(savePromptHistoryEntry(raw));
      setHistoryCursor(-1);
      setText("");
      setInlineBash({ running: true, command });
      try {
        const res = await api.runInlineBash(await props.resolveSessionId(), command);
        setInlineBash({
          running: false,
          command,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
        });
      } catch (err) {
        setInlineBash({
          running: false,
          command,
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: 1,
        });
      }
      return;
    }

    // Keep the one-line memory shortcut without intercepting Markdown prompts.
    const memoryFact = raw.match(/^#[ \t]+([^\r\n]+)$/)?.[1].trim();
    if (memoryFact && !attachments.length) {
      setHistoryItems(savePromptHistoryEntry(raw));
      setHistoryCursor(-1);
      setText("");
      try {
        await api.saveMemoryFact(await props.resolveSessionId(), memoryFact);
        props.onToast(`Saved to MEMORY.md: "${memoryFact.slice(0, 60)}"`, "success");
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : String(err), "error");
        setText(raw);
      }
      return;
    }

    const contextPrefix = props.pendingContext
      ? `[Selected element in Live Preview: \`${props.pendingContext.selector}\`${props.pendingContext.text ? ` — "${props.pendingContext.text}"` : ""}]\n`
      : "";
    const loopControl = /^\/loop\s+(stop|status)$/i.test(raw);
    const payloadText = loopControl ? raw : `${contextPrefix}${text}`.trim();
    if (!payloadText && !attachments.length) return;
    if (raw) {
      setHistoryItems(savePromptHistoryEntry(raw));
      setHistoryCursor(-1);
    }
    const payload = { orchestration: props.effort === "ultracode" ? undefined : director, text: payloadText, attachments, effort: props.effort };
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
      className={classNames("composer", dragging && "composer-drag", props.permissions === "readonly" && "composer-plan-mode")}
      onDragEnter={(e) => { e.preventDefault(); dragDepth.current++; setDragging(true); }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => { e.preventDefault(); dragDepth.current--; if (dragDepth.current <= 0) setDragging(false); }}
      onDrop={onDrop}
    >
      {dragging && <div className="drop-overlay">Drop to attach</div>}
      {diagSummary && diagSummary.errors > 0 && !props.running && (
        <div className="composer-diag-banner">
          <AlertTriangle size={12} />
          <span>
            {diagSummary.errors} LSP error{diagSummary.errors === 1 ? "" : "s"}
            {diagSummary.topFile ? ` in ${diagSummary.topFile}` : ""}
          </span>
          <button
            type="button"
            className="ghost-mini"
            onClick={() => {
              const target = diagSummary.topFile ? ` (starting in ${diagSummary.topFile})` : "";
              setText((prev) => prev
                ? `${prev}\nFix the active LSP type/compiler errors${target}.`
                : `Inspect and fix the ${diagSummary.errors} active LSP error${diagSummary.errors === 1 ? "" : "s"}${target}.`);
              taRef.current?.focus();
            }}
          >
            Fix errors
          </button>
        </div>
      )}
      {props.permissions === "readonly" && (
        <div className="composer-plan-banner">
          <Map size={12} />
          <span>Plan Mode · read-only exploration before edits</span>
          <button
            type="button"
            className="ghost-mini"
            onClick={() => props.onPermissions("auto")}
          >
            Shift+Tab to switch
          </button>
        </div>
      )}
      {inlineBash && (
        <div className="inline-bash-card">
          <div className="inline-bash-head">
            <Terminal size={12} />
            <code>$ {inlineBash.command}</code>
            {inlineBash.running ? (
              <span className="inline-bash-status">Running…</span>
            ) : (
              <span className={classNames("inline-bash-status", inlineBash.exitCode === 0 ? "ok" : "err")}>
                exit {inlineBash.exitCode ?? 0}{inlineBash.durationMs !== undefined ? ` · ${inlineBash.durationMs}ms` : ""}
              </span>
            )}
            {!inlineBash.running && (
              <button
                type="button"
                className="ghost-mini"
                onClick={() => {
                  const snippet = [
                    `Command: \`${inlineBash.command}\` (exit ${inlineBash.exitCode ?? 0})`,
                    inlineBash.stdout ? `\`\`\`\n${inlineBash.stdout.slice(0, 3000)}\n\`\`\`` : "",
                    inlineBash.stderr ? `stderr:\n\`\`\`\n${inlineBash.stderr.slice(0, 1500)}\n\`\`\`` : "",
                  ].filter(Boolean).join("\n");
                  setText((prev) => prev ? `${prev}\n${snippet}` : snippet);
                  setInlineBash(null);
                  taRef.current?.focus();
                }}
              >
                Send to chat
              </button>
            )}
            <button type="button" className="icon-btn" onClick={() => setInlineBash(null)} aria-label="Close bash output">
              <X size={12} />
            </button>
          </div>
          {(inlineBash.stdout || inlineBash.stderr) && (
            <pre className="inline-bash-pre">
              {inlineBash.stdout}
              {inlineBash.stderr ? `${inlineBash.stdout ? "\n" : ""}${inlineBash.stderr}` : ""}
            </pre>
          )}
        </div>
      )}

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

      {mentionOpen && (
        <div className="palette" role="listbox" aria-label="Mentions & context">
          <div className="palette-head">
            <Hash size={11} /> Context &amp; files <span><ArrowUpDown size={9} /> Tab · Esc</span>
          </div>
          {mentionItems.map((item, i) => (
            <button
              key={item.key}
              className={classNames("palette-item", i === mentionIndex && "active")}
              onMouseDown={(e) => { e.preventDefault(); applyMention(item); }}
              onMouseEnter={() => setMentionIndex(i)}
            >
              {item.kind === "skill" ? <BookOpen size={13} /> : item.kind === "context" ? <GitBranch size={13} /> : <FileText size={13} />}
              <span className="palette-label">{item.label}</span>
              <span className="palette-desc">{item.description}</span>
              <span className="palette-kind">{item.kind}</span>
            </button>
          ))}
        </div>
      )}

      <div className="composer-input-wrap">
        {!expandedOpen && (
          <button
            type="button"
            className={classNames("composer-expand-btn", (text.length >= 80 || text.includes("\n")) && "visible")}
            onClick={() => { setExpandedTab("write"); setExpandedOpen(true); }}
            title="Expand editor (⌘⇧E)"
            aria-label="Expand multiline editor"
          >
            <Maximize2 size={12} />
          </button>
        )}

        <textarea
          ref={taRef}
          aria-label={`Message ${props.agentName ?? "Chorux"}`}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setPaletteDismissed(false);
            setMentionDismissed(false);
            setHistoryCursor(-1);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onClick={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onPaste={onPaste}
          onFocus={() => setFocused(true)}
          onBlur={() => setTimeout(() => setFocused(false), 120)}
          onKeyDown={(e) => {
          // Shift+Tab cycles permission modes (Plan / Ask / Balanced / Full)
          if (e.key === "Tab" && e.shiftKey) {
            e.preventDefault();
            const curIdx = PERMISSION_CYCLE.indexOf(props.permissions);
            const nextMode = PERMISSION_CYCLE[(curIdx + 1) % PERMISSION_CYCLE.length];
            props.onPermissions(nextMode);
            props.onToast(`Permission mode: ${PERMISSION_LABELS[nextMode]}`, "info");
            return;
          }
          // Cmd+Shift+E expands multiline editor
          if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "e") {
            e.preventDefault();
            setExpandedOpen((v) => !v);
            return;
          }
          if (mentionOpen) {
            if (e.key === "ArrowDown") { e.preventDefault(); setMentionIndex((i) => (i + 1) % mentionItems.length); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setMentionIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length); return; }
            if (e.key === "Escape") { e.preventDefault(); setMentionDismissed(true); return; }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              applyMention(mentionItems[mentionIndex] ?? mentionItems[0]);
              return;
            }
          }
          if (paletteOpen) {
            const commandText = query?.trim().toLowerCase();
            const exactSkill = /^skill\s+(\S+)/.exec(commandText ?? "")?.[1] ?? commandText;
            const exactCommand = (slashMatch?.start === 0 && props.commands.some((command) => command.name === commandText))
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
          // Up/Down prompt history recall when caret is at start or end of single-line text
          const ta = e.currentTarget;
          if (e.key === "ArrowUp" && !e.metaKey && !e.ctrlKey && !e.altKey
            && (text === "" || (ta.selectionStart === 0 && ta.selectionEnd === 0)) && historyItems.length > 0) {
            e.preventDefault();
            if (historyCursor === -1) historyDraftRef.current = text;
            const nextCur = historyCursor === -1 ? historyItems.length - 1 : Math.max(0, historyCursor - 1);
            setHistoryCursor(nextCur);
            setText(historyItems[nextCur] ?? "");
            return;
          }
          if (e.key === "ArrowDown" && !e.metaKey && !e.ctrlKey && !e.altKey && historyCursor !== -1) {
            e.preventDefault();
            if (historyCursor >= historyItems.length - 1) {
              setHistoryCursor(-1);
              setText(historyDraftRef.current);
            } else {
              const nextCur = historyCursor + 1;
              setHistoryCursor(nextCur);
              setText(historyItems[nextCur] ?? "");
            }
            return;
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
          : typeof navigator !== "undefined" && /^ru/i.test(navigator.language)
            ? "Задай вопрос, опиши задачу или введи / для команд…"
            : "Ask a question, describe a task, or type / for commands…"}
        rows={1}
        spellCheck={false}
      />
      </div>

      <div className="composer-bar">
        <div className="composer-left">
          <div className="attach-wrap">
            <button className={classNames("bar-chip", attachOpen && "active")} title="Attach" onClick={(e) => { e.stopPropagation(); setAttachOpen((v) => !v); }} disabled={uploading}>
              <IconPaperclipClean size={16} />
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
                  if (selected) {
                    try {
                      const attachment = await api.folderAttachment(await props.resolveSessionId(), selected);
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
          <div className="workspace-wrap" ref={workspaceMenuRef}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setWorkspaceMenuOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !workspaceMenuOpen) return;
              event.stopPropagation();
              setWorkspaceMenuOpen(false);
              workspaceButtonRef.current?.focus();
            }}>
            <button type="button" ref={workspaceButtonRef}
              className={classNames("workspace-btn", workspaceMenuOpen && "active")}
              onClick={() => { setAttachOpen(false); setWorkspaceMenuOpen((open) => !open); }}
              disabled={workspaceBusy}
              aria-expanded={workspaceMenuOpen}
              title={`${props.workspace ?? "Workspace"} · New session or import`}>
              {workspaceBusy ? <Loader2 className="spin" size={13} /> : <FolderOpen size={13} />}
              <span>{workspaceLabel}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {workspaceMenuOpen && (
              <div className="workspace-menu session-entry-menu" role="group" aria-label="Start a session">
                <button type="button" className="session-entry-option" onClick={() => void newSessionViaFinder()}>
                  <FolderOpen size={16} />
                  <span><strong>Choose a folder</strong><small>Start a new session</small></span>
                </button>
                <button type="button" className="session-entry-option" onClick={() => {
                  setWorkspaceMenuOpen(false);
                  props.onOpenSessionImport();
                }}>
                  <History size={16} />
                  <span><strong>Import a conversation</strong><small>Codex, Claude Code or OpenCode</small></span>
                </button>
              </div>
            )}
          </div>
          {props.effort !== "ultracode" && <DirectorControl connections={props.connections} sessionId={props.sessionId} readOnly={props.permissions === "readonly"} value={director} worker={props.model} change={value => {
            setDirector(value);
            if (props.sessionId) storeDirector(props.sessionId, value);
          }} />}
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
            {recording ? <Square size={10} fill="currentColor" /> : <IconMicClean size={16} />}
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
              <IconArrowSend size={16} />
            </button>
          )}
        </div>
      </div>

      {voiceOpen && createPortal(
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
        </div>,
        document.body,
      )}

      {expandedOpen && (() => {
        const lineCount = text ? text.split("\n").length : 1;
        const approxTokens = text.trim() ? Math.max(1, Math.ceil(text.length / 4)) : 0;
        const closeExpanded = () => {
          setExpandedOpen(false);
          requestAnimationFrame(() => taRef.current?.focus());
        };
        const insertSnippet = (before: string, after = "") => {
          setExpandedTab("write");
          const el = expandedTaRef.current;
          if (!el) {
            setText((prev) => `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${before}${after}`);
            return;
          }
          const start = el.selectionStart ?? text.length;
          const end = el.selectionEnd ?? start;
          const selected = text.slice(start, end);
          const next = text.slice(0, start) + before + selected + after + text.slice(end);
          const caret = start + before.length + selected.length;
          setText(next);
          requestAnimationFrame(() => {
            el.focus();
            el.setSelectionRange(caret, caret);
          });
        };
        return createPortal(
          <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Expanded prompt editor" onClick={closeExpanded}>
            <div className="expanded-composer-modal" onClick={(e) => e.stopPropagation()}>
              <div className="expanded-composer-head">
                <div className="expanded-mode-tabs" role="tablist" aria-label="Editor mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={expandedTab === "write"}
                    aria-label="Edit markdown"
                    className={classNames(expandedTab === "write" && "active")}
                    onClick={() => {
                      setExpandedTab("write");
                      requestAnimationFrame(() => expandedTaRef.current?.focus());
                    }}
                  >
                    <Pencil size={11} /> Write
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={expandedTab === "preview"}
                    aria-label="Preview markdown"
                    className={classNames(expandedTab === "preview" && "active")}
                    onClick={() => setExpandedTab("preview")}
                  >
                    <Eye size={11} /> Preview
                  </button>
                </div>

                <div className="expanded-head-actions">
                  <button
                    type="button"
                    className="ghost-mini"
                    title="Wrap selection or insert fenced code block"
                    onClick={() => insertSnippet("```\n", "\n```")}
                  >
                    <Code2 size={11} /> Code block
                  </button>
                  <span className="expanded-hint">Tab indent · ⌘↵ send</span>
                  <button type="button" className="icon-btn" onClick={closeExpanded} aria-label="Close">
                    <Minimize2 size={13} />
                  </button>
                </div>
              </div>

              <div className="expanded-composer-surface">
                {expandedTab === "write" ? (
                  <textarea
                    ref={expandedTaRef}
                    autoFocus
                    className="expanded-composer-ta"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Write a structured prompt, spec, or multi-file request in Markdown…"
                    onKeyDown={(e) => {
                      if (e.key === "Escape") { e.preventDefault(); closeExpanded(); return; }
                      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "e") {
                        e.preventDefault();
                        closeExpanded();
                        return;
                      }
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        setExpandedOpen(false);
                        void submit();
                        return;
                      }
                      if (e.key === "Tab" && !e.shiftKey) {
                        e.preventDefault();
                        const el = e.currentTarget;
                        const start = el.selectionStart;
                        const end = el.selectionEnd;
                        const next = text.slice(0, start) + "  " + text.slice(end);
                        setText(next);
                        requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
                      }
                    }}
                  />
                ) : (
                  <div className="expanded-composer-preview">
                    {text.trim() ? (
                      <Markdown text={text} />
                    ) : (
                      <div className="expanded-preview-empty">Nothing to preview yet — switch to Write to draft Markdown.</div>
                    )}
                  </div>
                )}
              </div>

              <div className="expanded-composer-foot">
                <span className="expanded-count">
                  {lineCount} {lineCount === 1 ? "line" : "lines"} · {text.length.toLocaleString()} chars · ~{approxTokens} tok
                </span>
                <button type="button" className="ghost" onClick={closeExpanded}>Collapse</button>
                <button
                  type="button"
                  className="primary"
                  disabled={props.disabled || (!text.trim() && !attachments.length)}
                  onClick={() => { setExpandedOpen(false); void submit(); }}
                >
                  {props.running ? "Queue" : "Send"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        );
      })()}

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
