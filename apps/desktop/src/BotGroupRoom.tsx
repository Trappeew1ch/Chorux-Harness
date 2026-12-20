import { botAppearance, type BotAppearance } from "../../../packages/core/src/bot-identity";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AppWindow, ArrowDown, ArrowUp, Check, ChevronRight, Crown, FolderOpen,
  Loader2, Mic, MicOff, PanelLeft, Paperclip, Plus, SlidersHorizontal, Sparkles, Square, Trash2, Users, X,
} from "lucide-react";
import { LiveUsageBadge } from "./AgentStatus";
import { api, attachmentUrl, fileRawUrl } from "./api";
import { onClientResume, openResilientEventSource, useConnectionHealth } from "./resilience";
import { useVoiceRecorder } from "./useVoiceRecorder";
import { filesFromDataTransfer, type UploadCandidate } from "./attachments";
import {
  BotSkippedCard, BotTopAvatarStrip, BotTurnActivityCard, bubbleClusterPos, type BotTraceStep,
} from "./BotActivityTimeline";
import { BotMemoryPanel } from "./BotMemoryPanel";
import { CustomSelect } from "./CustomSelect";
import { BotFace, GroupAvatarCluster, formatMentionParts, formatThreadTime, messageText, portraitColor } from "./BotsShell";
import { BotInspectorResize, BotWorkspacePanel, type BotWorkspaceTab } from "./BotWorkspacePanel";
import { ApprovalCard as ThreadApprovalCard, AskCard, applyOptimisticReaction, ReactionChips } from "./Chat";
import { LiveBrowserMiniCard } from "./LiveBrowserMiniCard";
import { LiveBrowserPanel, type BrowserLiveState } from "./LiveBrowserPanel";
import { Markdown } from "./Markdown";
import { AnimatedView, useSlidingPill } from "./MotionPrimitives";
import {
  computeBottomScrollTop,
  isScrollbarPointerDown,
  isUpwardScrollKey,
  readScrollMetrics,
  resolveScrollStick,
  type ScrollMetrics,
} from "./scroll-stick";
import type {
  ApprovalRequest, AskRequest, Attachment, BotGroup, BotGroupReplyMode, BotProfile, ChatMessage, ChoruxEvent,
  LiveRunUsage, RunProgress, Session, SessionDetail,
} from "./types";
import { baseName, classNames, fitTextareaHeight, smoothScrollBehavior } from "./util";
import { chooseWorkspaceFolder } from "./workspace-folder";

type GroupInspectorTab = "browser" | "details";
type GroupDetailsTab = "overview" | "todos" | "memory" | "workspace";

interface GroupCreateInput {
  name?: string;
  members: string[];
  adminId?: string;
  notice?: string;
  mode: BotGroupReplyMode;
  cwd?: string;
}

function CreateGroupView({
  bots,
  onCreate,
  onCancel,
  canCancel,
}: {
  bots: BotProfile[];
  onCreate: (input: GroupCreateInput) => Promise<void>;
  onCancel: () => void;
  canCancel: boolean;
}) {
  const eligible = useMemo(() => bots.filter((b) => !b.isolated), [bots]);
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const [mode, setMode] = useState<BotGroupReplyMode>("admin");
  const [selected, setSelected] = useState<string[]>(() => eligible.slice(0, 4).map((b) => b.id));
  const [adminId, setAdminId] = useState<string>(() => (
    eligible.find((b) => b.isChief)?.id ?? eligible[0]?.id ?? ""
  ));
  const [cwd, setCwd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function toggleMember(botId: string) {
    setSelected((cur) => {
      const next = cur.includes(botId) ? cur.filter((id) => id !== botId) : [...cur, botId];
      if (adminId && !next.includes(adminId)) setAdminId(next[0] ?? "");
      else if (!adminId && next.length > 0) setAdminId(next[0]);
      return next;
    });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (selected.length === 0) {
      setError("Pick at least one non-isolated bot.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await onCreate({
        name: name.trim() || undefined,
        members: selected,
        adminId: selected.includes(adminId) ? adminId : selected[0],
        notice: notice.trim() || undefined,
        mode,
        cwd: cwd.trim() || undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create group chat.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bot-create">
      <div className="bot-create-head">
        <h2>New Group Chat</h2>
        <p>Put bots in one shared room with @mentions, admin triage or open discussion, shared todos, and shared memory.</p>
      </div>

      {error && <p className="bot-error">{error}</p>}

      <form className="bot-create-form" onSubmit={(e) => void submit(e)}>
        <div className="bot-create-row">
          <label className="bot-field">
            <span>Group name (optional)</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Launch War Room"
              autoFocus
            />
          </label>

          <div className="bot-field">
            <span>Reply mode</span>
            <div className="bot-mode-group" role="radiogroup" aria-label="Reply mode">
              <button
                type="button"
                className={classNames("bot-mode-btn", mode === "admin" && "active")}
                onClick={() => setMode("admin")}
              >
                Admin triages
              </button>
              <button
                type="button"
                className={classNames("bot-mode-btn", mode === "everyone" && "active")}
                onClick={() => setMode("everyone")}
              >
                Everyone replies
              </button>
            </div>
          </div>
        </div>

        <div className="bot-field">
          <span>Members ({selected.length} selected · private isolated bots stay excluded)</span>
          {eligible.length === 0 ? (
            <p className="bot-panel-empty">All existing bots are marked private/isolated. Create or un-isolate a bot first.</p>
          ) : (
            <div className="bot-group-member-grid">
              {eligible.map((b) => {
                const active = selected.includes(b.id);
                const app = botAppearance(b);
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={classNames("bot-group-member-chip", active && "active")}
                    style={portraitColor(app)}
                    onClick={() => toggleMember(b.id)}
                  >
                    <BotFace appearance={app} size={22} />
                    <span>{b.name}</span>
                    {b.isChief && <Crown size={11} />}
                    {active && <Check size={12} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {selected.length > 0 && (
          <div className="bot-create-row">
            <div className="bot-field">
              <span>Group Admin (default speaker)</span>
              <CustomSelect
                ariaLabel="Group Admin"
                value={adminId}
                options={eligible.filter((b) => selected.includes(b.id)).map((b) => ({
                  value: b.id,
                  label: `${b.name}${b.isChief ? " (Chief)" : ""}`,
                }))}
                onChange={(val) => setAdminId(val)}
              />
            </div>

            <label className="bot-field">
              <span>Shared workspace folder (optional)</span>
              <div className="bot-folder-row">
                <input
                  type="text"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder="Default workspace"
                />
                <button
                  type="button"
                  className="bot-folder-pick"
                  onClick={() => void chooseWorkspaceFolder("Choose group workspace").then((dir) => { if (dir) setCwd(dir); })}
                >
                  <FolderOpen size={13} /> Browse
                </button>
              </div>
            </label>
          </div>
        )}

        <label className="bot-field">
          <span>Pinned room notice (optional)</span>
          <textarea
            rows={2}
            value={notice}
            onChange={(e) => setNotice(e.target.value)}
            placeholder="Rules, release deadline, or shared scope all bots should see on every turn…"
          />
        </label>

        <div className="bot-create-actions">
          {canCancel && (
            <button type="button" className="bot-ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button type="submit" className="bot-button" disabled={busy || selected.length === 0}>
            {busy ? "Creating…" : "Create Group"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function BotGroupRoom({
  group,
  bots,
  groups = [],
  sessions = [],
  creating,
  onCreate,
  onCloseCreate,
  onPatch,
  onDelete,
  onGroupUpdated,
  onSelectBot,
  onSelectGroup,
  onShowSidebar,
  onOpenChat,
  onSessionChange,
}: {
  group?: BotGroup;
  bots: BotProfile[];
  groups?: BotGroup[];
  sessions?: Session[];
  creating: boolean;
  onCreate: (input: GroupCreateInput) => Promise<void>;
  onCloseCreate: () => void;
  onPatch: (groupId: string, patch: {
    name?: string;
    notice?: string | null;
    mode?: BotGroupReplyMode;
    members?: string[];
    adminId?: string | null;
    cwd?: string | null;
  }) => Promise<BotGroup>;
  onDelete: (groupId: string) => Promise<void>;
  onGroupUpdated: (group: BotGroup) => void;
  onSelectBot?: (id: string) => void;
  onSelectGroup?: (id: string) => void;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  onSessionChange?: () => void;
}) {
  if (creating || !group) {
    return (
      <div className="bots">
        <CreateGroupView bots={bots} onCreate={onCreate} onCancel={onCloseCreate} canCancel={Boolean(group)} />
      </div>
    );
  }

  return (
    <ActiveGroupRoom
      key={group.id}
      group={group}
      bots={bots}
      groups={groups}
      sessions={sessions}
      onPatch={onPatch}
      onDelete={onDelete}
      onGroupUpdated={onGroupUpdated}
      onSelectBot={onSelectBot}
      onSelectGroup={onSelectGroup}
      onShowSidebar={onShowSidebar}
      onOpenChat={onOpenChat}
      onSessionChange={onSessionChange}
    />
  );
}

function ActiveGroupRoom({
  group,
  bots,
  groups = [],
  sessions = [],
  onPatch,
  onDelete,
  onGroupUpdated,
  onSelectBot,
  onSelectGroup,
  onShowSidebar,
  onOpenChat,
  onSessionChange,
}: {
  group: BotGroup;
  bots: BotProfile[];
  groups?: BotGroup[];
  sessions?: Session[];
  onPatch: (groupId: string, patch: {
    name?: string;
    notice?: string | null;
    mode?: BotGroupReplyMode;
    members?: string[];
    adminId?: string | null;
    cwd?: string | null;
  }) => Promise<BotGroup>;
  onDelete: (groupId: string) => Promise<void>;
  onGroupUpdated: (group: BotGroup) => void;
  onSelectBot?: (id: string) => void;
  onSelectGroup?: (id: string) => void;
  onShowSidebar?: () => void;
  onOpenChat: (sessionId: string) => void;
  onSessionChange?: () => void;
}) {
  const [sessionId, setSessionId] = useState<string | undefined>(group.sessionId);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [progress, setProgress] = useState<RunProgress | null>(null);
  const [liveUsage, setLiveUsage] = useState<LiveRunUsage | null>(null);
  const [working, setWorking] = useState(Boolean(group.workingBotIds?.length));
  const connHealth = useConnectionHealth();
  const [inspector, setInspector] = useState<GroupInspectorTab | null>(null);
  const [detailsTab, setDetailsTab] = useState<GroupDetailsTab>("overview");
  const detailsPill = useSlidingPill<HTMLDivElement>(inspector === "details" ? detailsTab : undefined);
  const [workspaceTab, setWorkspaceTab] = useState<BotWorkspaceTab>("files");
  const [inspectorWidth, setInspectorWidth] = useState(420);
  const [liveBrowser, setLiveBrowser] = useState<BrowserLiveState | undefined>(undefined);
  const [memoryRefresh, setMemoryRefresh] = useState(0);
  const [collapsedRounds, setCollapsedRounds] = useState<Set<string>>(() => new Set());

  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const [statusNotice, setStatusNotice] = useState<string>();
  const [askQueue, setAskQueue] = useState<AskRequest[]>([]);
  const ask = askQueue[0] ?? null;
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [diffToken, setDiffToken] = useState(0);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [newTodoText, setNewTodoText] = useState("");
  const [todoBusy, setTodoBusy] = useState(false);

  // Settings draft inside Members inspector
  const [gName, setGName] = useState(group.name);
  const [gNotice, setGNotice] = useState(group.notice ?? "");
  const [gMode, setGMode] = useState<BotGroupReplyMode>(group.mode);
  const [gMembers, setGMembers] = useState<string[]>(group.members);
  const [gAdminId, setGAdminId] = useState<string>(group.adminId ?? "");
  const [gCwd, setGCwd] = useState(group.cwd ?? "");
  const [savingMeta, setSavingMeta] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const dragDepth = useRef(0);
  const [followBottom, setFollowBottom] = useState(true);
  const followBottomRef = useRef(true);
  const lastMetricsRef = useRef<ScrollMetrics | null>(null);
  const programmaticUntilRef = useRef(0);
  const userUpUntilRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const setGroupFollow = useCallback((next: boolean) => {
    followBottomRef.current = next;
    setFollowBottom(next);
  }, []);
  const pinGroupToBottom = useCallback((el: HTMLDivElement) => {
    programmaticUntilRef.current = performance.now() + 140;
    el.scrollTop = computeBottomScrollTop(el);
    lastMetricsRef.current = readScrollMetrics(el);
  }, []);
  const threadRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const attachFileRef = useRef<HTMLInputElement>(null);

  const voice = useVoiceRecorder({
    onTranscript: (spoken) => {
      setDraft((cur) => (cur.trimEnd() ? `${cur.trimEnd()} ${spoken}` : spoken));
      composerRef.current?.focus();
    },
    onError: (msg) => setSendError(msg),
  });

  const memberBots = useMemo(
    () => group.members.map((id) => bots.find((b) => b.id === id)).filter((b): b is BotProfile => Boolean(b)),
    [group.members, bots],
  );
  const nonIsolatedBots = useMemo(() => bots.filter((b) => !b.isolated), [bots]);
  const adminBot = bots.find((b) => b.id === group.adminId) ?? memberBots[0];

  useEffect(() => {
    setGName(group.name);
    setGNotice(group.notice ?? "");
    setGMode(group.mode);
    setGMembers(group.members);
    setGAdminId(group.adminId ?? "");
    setGCwd(group.cwd ?? "");
    setWorking(Boolean(group.workingBotIds?.length));
    if (group.sessionId) setSessionId(group.sessionId);
  }, [group]);

  const loadSession = useCallback(async (sid: string, signal?: AbortSignal) => {
    try {
      const next = await api.session(sid, "recent", signal);
      setDetail(next);
      setMessages(next.messages);
      setAskQueue(next.ask ? [next.ask] : []);
      setApproval(next.approval ?? null);
      setWorking(next.running || Boolean(group.workingBotIds?.length));
    } catch {
      /* ignore transient fetch errors while group initialises */
    }
  }, [group.workingBotIds?.length]);

  useEffect(() => {
    let active = true;
    const ctrl = new AbortController();
    (async () => {
      if (group.sessionId) {
        await loadSession(group.sessionId, ctrl.signal);
        return;
      }
      const res = await api.ensureGroupSession(group.id);
      if (!active) return;
      setSessionId(res.sessionId);
      onGroupUpdated(res.group);
      await loadSession(res.sessionId, ctrl.signal);
    })();
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [group.id, group.sessionId, loadSession, onGroupUpdated]);

  useEffect(() => {
    if (!sessionId) return;
    const handleFrame = (e: MessageEvent) => {
      let ev: ChoruxEvent;
      try { ev = JSON.parse(e.data) as ChoruxEvent; } catch { return; }
      if (ev.type === "turn.start") {
        setWorking(true);
      } else if (ev.type === "run.usage") {
        setLiveUsage(ev.usage);
      } else if (ev.type === "run.progress") {
        setProgress(ev.progress);
      } else if (ev.type === "message.start" || ev.type === "message.end") {
        const msg = ev.message;
        setMessages((prev) => {
          const withoutMatchedOptimistic = msg.role === "user"
            ? prev.filter((m) =>
                m.meta?.kind !== "optimistic"
                || messageText(m).trim() !== messageText(msg).trim(),
              )
            : prev;
          const idx = withoutMatchedOptimistic.findIndex((m) => m.id === msg.id);
          return idx === -1
            ? [...withoutMatchedOptimistic, msg]
            : withoutMatchedOptimistic.map((m, i) => (i === idx ? msg : m));
        });
      } else if (ev.type === "turn.end") {
        setWorking(false);
        setProgress(null);
        setLiveUsage(null);
        setAskQueue([]);
        setApproval(null);
        setDiffToken((n) => n + 1);
        setMemoryRefresh((n) => n + 1);
        void loadSession(sessionId);
        onSessionChange?.();
      } else if (ev.type === "ask.request") {
        const req: AskRequest = {
          requestId: ev.requestId,
          question: ev.question,
          header: ev.header,
          options: ev.options,
          multiple: ev.multiple,
        };
        setAskQueue((prev) => prev.some((q) => q.requestId === req.requestId) ? prev : [...prev, req]);
        setGroupFollow(true);
      } else if (ev.type === "approval.request") {
        setApproval({
          requestId: ev.requestId,
          title: ev.title,
          detail: ev.detail,
          integration: ev.integration,
          toolName: ev.toolName,
          actor: ev.actor,
          account: ev.account,
          summary: ev.summary,
          command: ev.command,
          filePath: ev.filePath,
          pattern: ev.pattern,
          suggestedPattern: ev.suggestedPattern,
          diffPreview: ev.diffPreview,
          riskLevel: ev.riskLevel,
          riskReasons: ev.riskReasons,
          categories: ev.categories,
          outsideWorkspace: ev.outsideWorkspace,
        });
        setGroupFollow(true);
      } else if (ev.type === "browser.state") {
        setLiveBrowser({
          open: Boolean(ev.open),
          url: ev.url,
          title: ev.title,
          profileLabel: ev.profileLabel,
          tabs: ev.tabs,
          activeTabId: ev.activeTabId,
          activeBrowserId: ev.activeBrowserId,
          browserCount: ev.browserCount,
          lastAction: ev.lastAction,
          recentActions: ev.recentActions,
          thumbAt: ev.thumbAt,
          attentionReason: ev.attentionReason,
        });
        if (ev.open && ev.attentionReason) {
          setInspector("browser");
        }
      }
    };
    const es = openResilientEventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events`, {
      staleTimeoutMs: 75_000,
      onOpen: (reconnected) => {
        if (reconnected) void loadSession(sessionId);
      },
      onMessage: handleFrame,
      events: { chorux: handleFrame },
    });
    const offResume = onClientResume(() => {
      void loadSession(sessionId);
    });
    return () => {
      es.close();
      offResume();
    };
  }, [sessionId, loadSession, onSessionChange]);

  useLayoutEffect(() => {
    lastMetricsRef.current = null;
    programmaticUntilRef.current = 0;
    userUpUntilRef.current = 0;
    touchStartYRef.current = null;
    setGroupFollow(true);
  }, [group.id, sessionId, setGroupFollow]);

  useLayoutEffect(() => {
    fitTextareaHeight(composerRef.current);
  }, [draft]);

  useLayoutEffect(() => {
    if (!followBottomRef.current) return;
    const el = threadRef.current;
    if (el) pinGroupToBottom(el);
  }, [messages, working, approval, ask, statusNotice, followBottom, pinGroupToBottom]);

  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    let frame: number | undefined;
    const fit = () => {
      if (!followBottomRef.current) return;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (followBottomRef.current && threadRef.current) pinGroupToBottom(threadRef.current);
      });
    };
    const resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(el);
    const mutationObserver = new MutationObserver(fit);
    mutationObserver.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [group.id, sessionId, messages.length, pinGroupToBottom]);

  const mentionCandidates = useMemo(() => [
    { id: "all", name: "all", subtitle: "Invite every member to respond" },
    ...memberBots.map((b) => ({
      id: b.id,
      name: b.name,
      subtitle: b.isChief ? "Chief coordinator" : b.role,
      bot: b,
    })),
  ], [memberBots]);

  const filteredMentions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return mentionCandidates.filter((c) => c.name.toLowerCase().startsWith(q));
  }, [mentionCandidates, mentionQuery]);

  function updateDraft(val: string) {
    setDraft(val);
    const match = val.match(/(?:^|\s)@([\p{L}\p{N}_-]*)$/u);
    if (match) {
      setMentionQuery(match[1]);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }
  }

  function insertMention(name: string) {
    const replaced = draft.replace(/(^|\s)@[\p{L}\p{N}_-]*$/u, `$1@${name} `);
    setDraft(replaced);
    setMentionQuery(null);
    composerRef.current?.focus();
  }

  async function resolveUploadSid(): Promise<string> {
    if (sessionId) return sessionId;
    const res = await api.ensureGroupSession(group.id);
    setSessionId(res.sessionId);
    onGroupUpdated(res.group);
    return res.sessionId;
  }

  async function uploadFiles(files: UploadCandidate[]) {
    if (!files.length) return;
    setUploading(true);
    setSendError(undefined);
    try {
      const sid = await resolveUploadSid();
      const added = await api.upload(sid, files);
      setAttachments((prev) => [...prev, ...added]);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not attach files");
    } finally {
      setUploading(false);
    }
  }

  async function sendMessage(overrideText?: string) {
    const text = (overrideText ?? draft).trim();
    const attached = overrideText ? [] : attachments;
    if ((!text && attached.length === 0) || sending || uploading) return;
    setSending(true);
    setSendError(undefined);
    setStatusNotice(undefined);
    setGroupFollow(true);
    if (threadRef.current) pinGroupToBottom(threadRef.current);
    const optimisticId = `local_grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const optimisticMsg: ChatMessage = {
      id: optimisticId,
      sessionId: sessionId ?? group.id,
      role: "user",
      createdAt: Date.now(),
      parts: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...attached.map((attachment) => ({ type: "attachment" as const, attachment })),
      ],
      meta: { kind: "optimistic" },
    };
    setMessages((prev) => [...prev, optimisticMsg]);
    if (!overrideText) {
      setDraft("");
      setAttachments([]);
      setMentionQuery(null);
    }
    try {
      const res = await api.runBotGroup(group.id, {
        message: text || undefined,
        attachments: attached.length ? attached : undefined,
      });
      setSessionId(res.sessionId);
      setWorking(true);
      await loadSession(res.sessionId);
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      setSendError(err instanceof Error ? err.message : "Could not send message to group.");
      if (!overrideText) {
        setDraft(text);
        if (attached.length) setAttachments((cur) => [...attached, ...cur]);
      }
    } finally {
      setSending(false);
    }
  }

  async function answerGroupAsk(request: AskRequest, answers: string[]) {
    if (!sessionId) return;
    setAskQueue((prev) => prev.filter((q) => q.requestId !== request.requestId));
    try {
      await api.answer(sessionId, request, answers);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not submit answer.");
    }
  }

  async function decideGroupApproval(
    request: ApprovalRequest,
    decision: boolean | "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) {
    if (!sessionId) return;
    setApproval(null);
    try {
      await api.approve(sessionId, request.requestId, decision, opts);
      if (decision === "session") setStatusNotice(`Allowed for session${opts?.pattern ? `: ${opts.pattern}` : ""}`);
      else if (decision === "always") setStatusNotice(opts?.trustPath ? `Trusted folder: ${opts.trustPath}` : `Saved rule: ${opts?.pattern ?? request.title}`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Approval failed.");
    }
  }

  async function handleGroupReaction(messageId: string, reaction: string) {
    if (!sessionId) return;
    const prev = messages;
    setMessages((cur) => applyOptimisticReaction(cur, messageId, reaction));
    try {
      await api.reactMessage(sessionId, messageId, reaction);
    } catch (err) {
      setMessages(prev);
      setSendError(err instanceof Error ? err.message : "Could not save reaction.");
    }
  }

  async function stopRun() {
    await api.stopBotGroup(group.id).catch(() => undefined);
    setWorking(false);
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (filteredMentions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIdx((i) => (i + 1) % filteredMentions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIdx((i) => (i - 1 + filteredMentions.length) % filteredMentions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertMention(filteredMentions[mentionIdx].name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  }

  async function mutateTodo(input: { action: "add" | "check" | "remove" | "clear"; text?: string; id?: string; done?: boolean }) {
    if (todoBusy) return;
    setTodoBusy(true);
    try {
      const res = await api.updateGroupTodos(group.id, input);
      onGroupUpdated(res.group);
      if (input.action === "add") setNewTodoText("");
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Todo update failed.");
    } finally {
      setTodoBusy(false);
    }
  }

  async function saveGroupSettings(e: React.FormEvent) {
    e.preventDefault();
    if (gMembers.length === 0) return;
    setSavingMeta(true);
    try {
      const updated = await onPatch(group.id, {
        name: gName.trim() || group.name,
        notice: gNotice.trim() || null,
        mode: gMode,
        members: gMembers,
        adminId: gAdminId && gMembers.includes(gAdminId) ? gAdminId : gMembers[0],
        cwd: gCwd.trim() || null,
      });
      onGroupUpdated(updated);
    } finally {
      setSavingMeta(false);
    }
  }

  const visibleMessages = useMemo(
    () => messages.filter((m) => !m.meta?.hidden && m.meta?.kind !== "tool_results"),
    [messages],
  );
  const groupTimeline = useMemo(() => {
    type TimelineItem =
      | { kind: "user"; msg: ChatMessage }
      | { kind: "round"; key: string; createdAt: number; items: ChatMessage[] };
    const out: TimelineItem[] = [];
    for (const msg of visibleMessages) {
      if (msg.role === "user") {
        out.push({ kind: "user", msg });
        continue;
      }
      const turnKey = typeof msg.meta?.turnId === "string" ? String(msg.meta.turnId) : undefined;
      const prev = out[out.length - 1];
      if (prev && prev.kind === "round" && (!turnKey || prev.key === turnKey || prev.key.startsWith("round-"))) {
        if (!turnKey || prev.key === turnKey) {
          prev.items.push(msg);
          continue;
        }
      }
      out.push({ kind: "round", key: turnKey || `round-${msg.id}`, createdAt: msg.createdAt, items: [msg] });
    }
    return out;
  }, [visibleMessages]);
  const openTodosCount = group.todos.filter((t) => !t.done).length;
  function openDetails(tab: GroupDetailsTab = "overview") {
    setDetailsTab(tab);
    setInspector("details");
  }

  return (
    <div className="bot-room bot-group-room">
      {onShowSidebar && (
        <BotTopAvatarStrip
          bots={bots}
          groups={groups}
          sessions={sessions}
          activeGroupId={group.id}
          onSelectBot={onSelectBot}
          onSelectGroup={onSelectGroup}
        />
      )}

      <header className="bot-head">
        <div className="bot-head-left">
          {onShowSidebar && (
            <button type="button" className="icon-btn" onClick={onShowSidebar} aria-label="Show sidebar">
              <PanelLeft size={16} />
            </button>
          )}
          <button
            type="button"
            className="bot-head-identity"
            onClick={() => openDetails("overview")}
            title={`${group.name} · Open details`}
          >
            <GroupAvatarCluster bots={memberBots} size={28} working={working} />
            <span className="bot-head-identity-text">
              <span className="bot-head-title-row">
                <h2 className="bot-head-title">{group.name}</h2>
              </span>
              <span className={classNames("bot-head-sub", working && "working")}>
                {working ? (progress?.detail || "Collaborating…") : `${memberBots.length} members`}
              </span>
            </span>
          </button>
          {working && <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} />}
          {(!connHealth.online || connHealth.reconnecting) && (
            <span className={classNames("conn-pill", !connHealth.online ? "offline" : "reconnecting")} role="status">
              <span className="conn-dot" aria-hidden="true" />
              <span>{!connHealth.online ? "Offline" : "Reconnecting…"}</span>
            </span>
          )}
        </div>

        <div className="bot-head-actions">
          <button
            type="button"
            className={classNames(
              "bot-head-icon-btn",
              inspector === "browser" && "active",
              (liveBrowser?.open || detail?.browser?.open) && "live",
            )}
            onClick={() => setInspector((c) => (c === "browser" ? null : "browser"))}
            title="Live browser"
            aria-label="Live browser"
            aria-pressed={inspector === "browser"}
          >
            <AppWindow size={15} />
            {(liveBrowser?.open || detail?.browser?.open) && <span className="browser-live-dot" aria-label="Browser active" />}
          </button>
          <button
            type="button"
            className={classNames("bot-head-icon-btn", inspector === "details" && "active")}
            onClick={() => setInspector((c) => (c === "details" ? null : "details"))}
            title="Group details, checklist & memory"
            aria-label="Group details"
            aria-pressed={inspector === "details"}
          >
            <SlidersHorizontal size={15} />
            {openTodosCount > 0 && <span className="bot-head-dot-count">{openTodosCount}</span>}
          </button>
        </div>
      </header>

      <div className="bot-main">
        <section
          className={classNames("bot-chat", dragging && "dragging")}
          onDragEnter={(e) => {
            if (e.dataTransfer?.types.includes("Files")) {
              dragDepth.current += 1;
              setDragging(true);
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer?.types.includes("Files")) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }
          }}
          onDragLeave={() => {
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            if (e.dataTransfer) void filesFromDataTransfer(e.dataTransfer).then(uploadFiles);
          }}
        >
          <div className="bot-stage-backdrop" aria-hidden="true" />
          {visibleMessages.length === 0 ? (
            <div className="bot-empty">
              <div className="bot-empty-stage">
                <div className="bot-empty-halo">
                  <GroupAvatarCluster bots={memberBots} size={58} working={working} />
                </div>
                <h3>{group.name}</h3>
                <p>
                  {group.mode === "admin"
                    ? `${adminBot?.name ?? "The group coordinator"} routes requests automatically — or @mention any bot directly.`
                    : `${memberBots.length} bots listen together and join only when needed.`}
                </p>
              </div>
              <div className="bot-starter-pills" aria-label="Group starter suggestions">
                {[
                  { title: "Brainstorm with the group", prompt: "@all Introduce how you can help in 2 crisp lines." },
                  { title: "Plan next milestones", prompt: "Coordinate together to outline our next 3 concrete milestones and add them to shared checklist." },
                ].map((starter) => (
                  <button
                    key={starter.title}
                    type="button"
                    className="bot-starter-pill"
                    onClick={() => { setDraft(starter.prompt); composerRef.current?.focus(); }}
                  >
                    <Sparkles size={13} />
                    <span>{starter.title}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              className="bot-thread"
              ref={threadRef}
              onLoadCapture={() => {
                const el = threadRef.current;
                if (el && followBottomRef.current) pinGroupToBottom(el);
              }}
              onPointerDown={(event) => {
                if (isScrollbarPointerDown(event)) userUpUntilRef.current = performance.now() + 600;
              }}
              onTouchStart={(event) => {
                touchStartYRef.current = event.touches[0]?.clientY ?? null;
              }}
              onTouchMove={(event) => {
                const y = event.touches[0]?.clientY;
                if (y !== undefined && touchStartYRef.current !== null && y > touchStartYRef.current + 4) {
                  userUpUntilRef.current = performance.now() + 300;
                }
                if (y !== undefined) touchStartYRef.current = y;
              }}
              onKeyDown={(event) => {
                if (isUpwardScrollKey(event.key)) userUpUntilRef.current = performance.now() + 300;
              }}
              onWheel={(event) => {
                if (event.deltaY < -2) userUpUntilRef.current = performance.now() + 300;
              }}
              onScroll={(event) => {
                const el = event.currentTarget;
                const next = readScrollMetrics(el);
                const prev = lastMetricsRef.current ?? next;
                lastMetricsRef.current = next;
                const nowMs = performance.now();
                const resolved = resolveScrollStick({
                  wasStuck: followBottomRef.current,
                  prev,
                  next,
                  inProgrammatic: nowMs < programmaticUntilRef.current,
                  recentUserUp: nowMs < userUpUntilRef.current,
                  threshold: 80,
                });
                if (resolved.rePin) {
                  setGroupFollow(true);
                  pinGroupToBottom(el);
                  return;
                }
                setGroupFollow(resolved.stick);
              }}
            >
              {groupTimeline.map((entry, entryIdx) => {
                if (entry.kind === "user") {
                  const msg = entry.msg;
                  const fromBot = typeof msg.meta?.fromBotName === "string" ? String(msg.meta.fromBotName) : undefined;
                  const prevEntry = entryIdx > 0 ? groupTimeline[entryIdx - 1] : undefined;
                  const nextEntry = entryIdx + 1 < groupTimeline.length ? groupTimeline[entryIdx + 1] : undefined;
                  const prevSameUser = Boolean(
                    prevEntry?.kind === "user" && !fromBot && !prevEntry.msg.meta?.fromBotName && (msg.createdAt - prevEntry.msg.createdAt) <= 5 * 60_000,
                  );
                  const nextSameUser = Boolean(
                    nextEntry?.kind === "user" && !fromBot && !nextEntry.msg.meta?.fromBotName && (nextEntry.msg.createdAt - msg.createdAt) <= 5 * 60_000,
                  );
                  const uPos = bubbleClusterPos(prevSameUser, nextSameUser);
                  const showTime = uPos === "solo" || uPos === "last";
                  return (
                    <div key={msg.id} className={classNames("bot-msg user", `cluster-${uPos}`, prevSameUser && "cluster-cont")}>
                      <div className="bot-user-wrap">
                        <div className={classNames("bot-user-bubble", `cluster-${uPos}`)}>
                          {fromBot && <div className="bot-group-sender-tag">Posted by @{fromBot}</div>}
                          <div className="bot-user-text">{formatMentionParts(messageText(msg))}</div>
                          {msg.parts.filter((p) => p.type === "attachment").map((p, i) => {
                            const att = (p as { attachment: Attachment }).attachment;
                            return (
                              <span key={i} className="bot-att-chip">
                                <Paperclip size={11} /> {att.name}
                              </span>
                            );
                          })}
                        </div>
                        {showTime && (
                          <time className="bot-user-outer-time">{formatThreadTime(msg.createdAt)}</time>
                        )}
                      </div>
                    </div>
                  );
                }

                const { key: roundKey, createdAt: roundAt, items } = entry;
                const repliesOnly = items.filter((m) => m.meta?.kind !== "group-skip");
                const skippedOnly = items.filter((m) => m.meta?.kind === "group-skip");
                const participantApps: Array<{ id: string; name: string; app: BotAppearance }> = [];
                const seenP = new Set<string>();
                for (const m of items) {
                  const bid = String(m.meta?.botId ?? m.meta?.botName ?? m.id);
                  if (seenP.has(bid)) continue;
                  seenP.add(bid);
                  const b = bots.find((x) => x.id === m.meta?.botId);
                  const app = (m.meta?.appearance as BotAppearance | undefined)
                    ?? (b ? botAppearance(b) : botAppearance({ id: bid, name: String(m.meta?.botName ?? "Bot"), role: String(m.meta?.botRole ?? "assistant") }));
                  participantApps.push({ id: bid, name: String(m.meta?.botName ?? b?.name ?? "Bot"), app });
                }
                const showFoldBar = items.length > 1 || skippedOnly.length > 0;
                const isCollapsed = collapsedRounds.has(roundKey);

                return (
                  <div key={roundKey} className="bot-group-round">
                    {showFoldBar && (
                      <button
                        type="button"
                        className={classNames("bot-group-round-bar", !isCollapsed && "open")}
                        onClick={() => setCollapsedRounds((cur) => {
                          const next = new Set(cur);
                          if (next.has(roundKey)) next.delete(roundKey);
                          else next.add(roundKey);
                          return next;
                        })}
                        aria-expanded={!isCollapsed}
                      >
                        <span className="bot-group-round-count">
                          {repliesOnly.length} {repliesOnly.length === 1 ? "reply" : "replies"}
                          {skippedOnly.length > 0 ? ` · ${skippedOnly.length} skipped` : ""}, participants:
                        </span>
                        <span className="bot-group-round-faces">
                          {participantApps.slice(0, 5).map((p) => (
                            <span key={p.id} className="bot-group-round-face" title={p.name}>
                              <BotFace appearance={p.app} size={16} />
                            </span>
                          ))}
                        </span>
                        <strong>{participantApps.length} {participantApps.length === 1 ? "agent" : "agents"}</strong>
                        <time>{formatThreadTime(roundAt)}</time>
                        <ChevronRight size={13} className={classNames(!isCollapsed && "rotated")} />
                      </button>
                    )}

                    {!isCollapsed && items.map((msg, msgIdx) => {
                      const speakerBot = bots.find((b) => b.id === msg.meta?.botId);
                      const app = (msg.meta?.appearance as BotAppearance | undefined)
                        ?? (speakerBot ? botAppearance(speakerBot) : botAppearance({ id: "group", name: String(msg.meta?.botName ?? "Bot"), role: String(msg.meta?.botRole ?? "assistant") }));
                      const speakerName = String(msg.meta?.botName ?? speakerBot?.name ?? "Bot");
                      const speakerRole = String(msg.meta?.botRole ?? speakerBot?.role ?? "");
                      const workerSessionId = typeof msg.meta?.workerSessionId === "string" ? String(msg.meta.workerSessionId) : undefined;
                      const toolCount = typeof msg.meta?.toolCount === "number" ? Number(msg.meta.toolCount) : 0;
                      const durationMs = typeof msg.meta?.durationMs === "number" ? Number(msg.meta.durationMs) : undefined;

                      if (msg.meta?.kind === "approval-decision") {
                        const approved = msg.meta.approved !== false && msg.meta.decision !== "deny";
                        return (
                          <div key={msg.id} className={classNames("approval-decision-chip", approved ? "is-approved" : "is-denied")}>
                            {approved ? <Check size={12} /> : <X size={12} />}
                            <span>{messageText(msg)}</span>
                          </div>
                        );
                      }

                      if (msg.meta?.kind === "group-skip") {
                        return (
                          <BotSkippedCard
                            key={msg.id}
                            botName={speakerName}
                            appearance={app}
                            toolCount={toolCount}
                            durationMs={durationMs}
                            workerSessionId={workerSessionId}
                            onOpenThread={onOpenChat}
                          />
                        );
                      }

                      const rawTools = Array.isArray(msg.meta?.tools)
                        ? (msg.meta?.tools as Array<{ id: string; name: string; input?: unknown; isError?: boolean; durationMs?: number }>)
                        : [];
                      const traceSteps: BotTraceStep[] = rawTools.map((t) => ({
                        id: t.id,
                        name: t.name,
                        input: t.input,
                        isError: t.isError,
                        durationMs: t.durationMs,
                      }));
                      const syntheticSubagent = traceSteps.length === 0 && workerSessionId && (toolCount > 0 || durationMs != null)
                        ? [{
                            id: `${msg.id}-trace`,
                            label: speakerName,
                            bot: speakerBot,
                            role: speakerRole,
                            status: "done" as const,
                            durationMs,
                            toolCount,
                            sessionId: workerSessionId,
                          }]
                        : [];
                      const curBotKey = String(msg.meta?.botId ?? speakerName);
                      const prevItem = msgIdx > 0 ? items[msgIdx - 1] : undefined;
                      const nextItem = msgIdx + 1 < items.length ? items[msgIdx + 1] : undefined;
                      const prevSameBot = Boolean(
                        prevItem && prevItem.meta?.kind !== "group-skip" && String(prevItem.meta?.botId ?? prevItem.meta?.botName ?? "") === curBotKey,
                      );
                      const nextSameBot = Boolean(
                        nextItem && nextItem.meta?.kind !== "group-skip" && String(nextItem.meta?.botId ?? nextItem.meta?.botName ?? "") === curBotKey,
                      );
                      const gPos = bubbleClusterPos(prevSameBot, nextSameBot);
                      const showSpeakerHead = gPos === "solo" || gPos === "first";
                      const showAvatar = gPos === "solo" || gPos === "last";
                      const showFoot = gPos === "solo" || gPos === "last";

                      return (
                        <div
                          key={msg.id}
                          className={classNames("bot-msg assistant group", `cluster-${gPos}`, prevSameBot && "cluster-tight")}
                          style={portraitColor(app)}
                        >
                          <div className={classNames("bot-msg-avatar", !showAvatar && "spacer")}>
                            {showAvatar && <BotFace appearance={app} size={28} />}
                          </div>
                          <div className="bot-assistant-block">
                            {(traceSteps.length > 0 || syntheticSubagent.length > 0) && (
                              <BotTurnActivityCard
                                sessionId={workerSessionId}
                                tools={traceSteps}
                                subagents={syntheticSubagent}
                                durationMs={durationMs}
                                onOpenThread={onOpenChat}
                              />
                            )}
                            <div className={classNames("bot-assistant-bubble", `cluster-${gPos}`)}>
                              {showSpeakerHead && (
                                <div className="bot-group-speaker-head">
                                  <strong>{speakerName}</strong>
                                  {speakerRole && <span>{speakerRole}</span>}
                                </div>
                              )}
                              <div className="bot-assistant-body">
                                <Markdown
                                  text={messageText(msg)}
                                  sessionId={workerSessionId ?? sessionId}
                                  onFormSubmit={(sub) => sendMessage(sub.summaryText)}
                                />
                              </div>
                              {showFoot && <time className="bot-bubble-inline-time">{formatThreadTime(msg.createdAt)}</time>}
                            </div>
                            <ReactionChips
                              reactions={msg.meta?.reactions}
                              onToggle={sessionId ? (r) => void handleGroupReaction(msg.id, r) : undefined}
                            />
                            {sessionId && (
                              <div className="bot-msg-actions assistant">
                                {(["👍", "❤️", "🔥"] as const).map((emoji) => (
                                  <button
                                    key={emoji}
                                    type="button"
                                    className={classNames("bot-react-btn", Boolean((msg.meta?.reactions as Record<string, number> | undefined)?.[emoji]) && "active")}
                                    onClick={() => void handleGroupReaction(msg.id, emoji)}
                                    title={`React ${emoji}`}
                                  >
                                    {emoji}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {working && (
                <div className="bot-typing-row" role="status">
                  <GroupAvatarCluster bots={memberBots} size={20} working />
                  <div className="bot-typing-pill">
                    <span className="bot-typing-dots" aria-hidden="true">
                      <i /><i /><i />
                    </span>
                    <span className="bot-typing-label">{progress?.detail || "Collaborating…"}</span>
                  </div>
                </div>
              )}
              {approval && (
                <ThreadApprovalCard
                  approval={approval}
                  onDecide={(decision, opts) => void decideGroupApproval(approval, decision, opts)}
                />
              )}
              {ask && (
                <AskCard
                  ask={ask}
                  agentName={group.name}
                  onSubmit={(answers) => void answerGroupAsk(ask, answers)}
                />
              )}
              {statusNotice && !sendError && (
                <div className="inline-notice is-success" role="status">
                  <span>{statusNotice}</span>
                  <button type="button" onClick={() => setStatusNotice(undefined)} title="Dismiss"><X size={11} /></button>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          )}

          {!followBottom && messages.length > 0 && (
            <button
              type="button"
              className="bot-jump-bottom"
              onClick={() => {
                setGroupFollow(true);
                if (threadRef.current) pinGroupToBottom(threadRef.current);
              }}
              aria-label="Jump to latest"
            >
              <ArrowDown size={14} />
            </button>
          )}

          <div className="bot-composer-wrap">
            {(liveBrowser?.open || detail?.browser?.open) && inspector !== "browser" && (
              <LiveBrowserMiniCard
                sessionId={sessionId}
                state={liveBrowser ?? detail?.browser}
                running={working}
                onOpenLive={() => setInspector("browser")}
                onStateChange={setLiveBrowser}
                onContinue={() => {
                  if (!working) void sendMessage("I finished in the built-in browser — please inspect the page and continue.");
                }}
              />
            )}
            {sendError && <p className="bot-error">{sendError}</p>}

            <form
              className="bot-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void sendMessage();
              }}
            >
              {filteredMentions.length > 0 && (
                <div className="bot-mention-menu" role="listbox" aria-label="Mention group member">
                  {filteredMentions.map((cand, idx) => (
                    <button
                      key={cand.id}
                      type="button"
                      className={classNames("bot-mention-item", idx === mentionIdx && "active")}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        insertMention(cand.name);
                      }}
                    >
                      <strong>@{cand.name}</strong>
                      <span>{cand.subtitle}</span>
                    </button>
                  ))}
                </div>
              )}

              {attachments.length > 0 && (
                <div className="bot-composer-attachments">
                  {attachments.map((att) => (
                    <span key={att.id} className="bot-att-pill">
                      {att.kind === "image" ? (
                        <img
                          src={attachmentUrl(att.path ?? att.id)}
                          alt=""
                          onError={(event) => {
                            const node = event.currentTarget;
                            if (!node.dataset.fallback && att.path && !/^https?:\/\//i.test(att.path) && !att.path.startsWith("data:")) {
                              node.dataset.fallback = "1";
                              node.src = fileRawUrl(att.path, sessionId);
                            }
                          }}
                        />
                      ) : <Paperclip size={11} />}
                      <span>{att.name}</span>
                      <button type="button" onClick={() => setAttachments((p) => p.filter((x) => x.id !== att.id))} aria-label="Remove attachment">
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <textarea
                ref={composerRef}
                rows={1}
                value={draft}
                onChange={(e) => updateDraft(e.target.value)}
                onKeyDown={onComposerKeyDown}
                placeholder={`Message ${group.name}…`}
              />

              <div className="bot-composer-bar">
                <div className="bot-composer-tools">
                  <button
                    type="button"
                    className="bot-attach-trigger"
                    disabled={uploading}
                    onClick={() => attachFileRef.current?.click()}
                    aria-label="Attach files"
                    title="Attach files"
                  >
                    {uploading ? <Loader2 size={14} className="spin" /> : <Plus size={15} />}
                  </button>
                </div>

                <div className="bot-composer-send">
                  <button
                    type="button"
                    className={classNames("bot-mic-btn", voice.recording && "recording")}
                    onClick={() => void voice.toggle()}
                    disabled={voice.transcribing || uploading}
                    aria-label={voice.recording ? "Stop dictation" : "Voice message"}
                    title={voice.recording ? "Stop dictation" : "Dictate message"}
                  >
                    {voice.transcribing ? <Loader2 size={14} className="spin" /> : voice.recording ? <MicOff size={14} /> : <Mic size={14} />}
                  </button>
                  {working ? (
                    <button type="button" className="bot-stop-btn" onClick={() => void stopRun()}>
                      <Square size={12} /> <span>Stop</span>
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="bot-send-btn"
                      disabled={(!draft.trim() && attachments.length === 0) || sending || uploading}
                      aria-label="Send group message"
                    >
                      <ArrowUp size={15} />
                    </button>
                  )}
                </div>
              </div>

              <input
                ref={attachFileRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []).map((file) => ({ file, path: file.name }));
                  e.target.value = "";
                  void uploadFiles(files);
                }}
              />
            </form>
          </div>
        </section>

        {inspector && (
          <aside className="bot-inspector morph-enter" style={{ width: inspectorWidth, flex: `0 0 ${inspectorWidth}px` }}>
            <BotInspectorResize width={inspectorWidth} onWidthChange={setInspectorWidth} />
            <div className="bot-inspector-head">
              <strong>{inspector === "browser" ? `${group.name} · Browser` : group.name}</strong>
              <button type="button" className="icon-btn" onClick={() => setInspector(null)} aria-label="Close panel">
                <X size={14} />
              </button>
            </div>

            {inspector === "browser" && (
              <div className="bot-inspector-stage morph-enter">
                <LiveBrowserPanel
                  sessionId={sessionId}
                  state={liveBrowser ?? detail?.browser}
                  running={working}
                  onEnsureSession={resolveUploadSid}
                  onStateChange={setLiveBrowser}
                  onContinueInChat={() => {
                    if (!working) void sendMessage("I finished in the built-in browser — please inspect the page and continue.");
                  }}
                  onSnapToChat={(screenshotPath) => {
                    setAttachments((prev) => [
                      ...prev,
                      { id: `snap-${Date.now()}`, kind: "image", name: baseName(screenshotPath), path: screenshotPath },
                    ]);
                    composerRef.current?.focus();
                  }}
                />
              </div>
            )}

            {inspector === "details" && (
              <>
                <div className="bot-details-tabs" role="tablist" aria-label="Group details sections" ref={detailsPill.containerRef}>
                  {([
                    ["overview", "Overview"],
                    ["todos", openTodosCount > 0 ? `Checklist (${openTodosCount})` : "Checklist"],
                    ["memory", "Memory"],
                    ["workspace", "Workspace"],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      ref={detailsPill.setItemRef(id)}
                      type="button"
                      role="tab"
                      aria-selected={detailsTab === id}
                      className={classNames("bot-details-tab", detailsTab === id && "active")}
                      onClick={() => setDetailsTab(id)}
                    >
                      {label}
                    </button>
                  ))}
                  <span className="sliding-pill-indicator bot-details-indicator" style={detailsPill.pillStyle} aria-hidden="true" />
                </div>

                <AnimatedView viewKey={detailsTab} className="bot-inspector-stage">
                {detailsTab === "overview" && (
                  <form className="bot-profile-form bot-inspector-content" onSubmit={(e) => void saveGroupSettings(e)}>
                    <div className="bot-overview-hero">
                      <GroupAvatarCluster bots={memberBots} size={40} working={working} />
                      <div className="bot-overview-copy">
                        <strong>{group.name}</strong>
                        <span>{memberBots.length} members · {gMode === "admin" ? "Coordinator triage" : "Open room"}</span>
                      </div>
                      <LiveUsageBadge liveUsage={liveUsage} sessionUsage={detail?.usage} compact />
                    </div>

                    <label>
                      <span>Group name</span>
                      <input type="text" value={gName} onChange={(e) => setGName(e.target.value)} />
                    </label>

                    <div className="bot-field">
                      <span>Reply mode</span>
                      <div className="bot-mode-group">
                        <button
                          type="button"
                          className={classNames("bot-mode-btn", gMode === "admin" && "active")}
                          onClick={() => setGMode("admin")}
                        >
                          Admin triages
                        </button>
                        <button
                          type="button"
                          className={classNames("bot-mode-btn", gMode === "everyone" && "active")}
                          onClick={() => setGMode("everyone")}
                        >
                          Everyone
                        </button>
                      </div>
                    </div>

                    <div className="bot-field">
                      <span>Group Admin</span>
                      <CustomSelect
                        ariaLabel="Group Admin"
                        value={gAdminId}
                        options={nonIsolatedBots.filter((b) => gMembers.includes(b.id)).map((b) => ({
                          value: b.id,
                          label: b.name,
                        }))}
                        onChange={(val) => setGAdminId(val)}
                      />
                    </div>

                    <div className="bot-field">
                      <span>Members</span>
                      <div className="bot-group-member-grid">
                        {nonIsolatedBots.map((b) => {
                          const active = gMembers.includes(b.id);
                          return (
                            <button
                              key={b.id}
                              type="button"
                              className={classNames("bot-group-member-chip", active && "active")}
                              onClick={() => {
                                if (active && gMembers.length <= 1) return;
                                setGMembers((cur) => (active ? cur.filter((id) => id !== b.id) : [...cur, b.id]));
                              }}
                            >
                              <span>{b.name}</span>
                              {active && <Check size={11} />}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <label>
                      <span>Workspace folder</span>
                      <div className="bot-folder-row">
                        <input
                          type="text"
                          value={gCwd}
                          onChange={(e) => setGCwd(e.target.value)}
                          placeholder="Default workspace"
                        />
                        <button
                          type="button"
                          className="bot-folder-pick"
                          onClick={() => void chooseWorkspaceFolder("Choose group workspace").then((dir) => { if (dir) setGCwd(dir); })}
                        >
                          <FolderOpen size={12} />
                        </button>
                      </div>
                      {gCwd && <small>{baseName(gCwd)}</small>}
                    </label>

                    <label>
                      <span>Room instructions</span>
                      <textarea rows={3} value={gNotice} onChange={(e) => setGNotice(e.target.value)} />
                    </label>

                    <div className="bot-profile-actions">
                      <button type="submit" className="bot-button" disabled={savingMeta}>
                        {savingMeta ? "Saving…" : "Save changes"}
                      </button>
                      {!confirmDelete ? (
                        <button type="button" className="bot-danger" onClick={() => setConfirmDelete(true)}>
                          Delete group
                        </button>
                      ) : (
                        <span className="bot-confirm-delete">
                          <button type="button" className="bot-danger solid" onClick={() => void onDelete(group.id)}>
                            <Trash2 size={11} /> Confirm
                          </button>
                          <button type="button" className="bot-text-action" onClick={() => setConfirmDelete(false)}>
                            Cancel
                          </button>
                        </span>
                      )}
                    </div>
                  </form>
                )}

                {detailsTab === "todos" && (
                  <div className="bot-inspector-content">
                    <form
                      className="bot-mem-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (newTodoText.trim()) void mutateTodo({ action: "add", text: newTodoText.trim() });
                      }}
                    >
                      <div className="bot-mem-form-row">
                        <input
                          type="text"
                          value={newTodoText}
                          onChange={(e) => setNewTodoText(e.target.value)}
                          placeholder="Add shared task for the group…"
                          disabled={todoBusy}
                        />
                        <button type="submit" className="bot-button" disabled={todoBusy || !newTodoText.trim()}>
                          <Plus size={12} /> Add
                        </button>
                      </div>
                    </form>

                    {group.todos.some((t) => t.done) && (
                      <div className="bot-section-head">
                        <span>{openTodosCount} open · {group.todos.length - openTodosCount} done</span>
                        <button type="button" className="bot-text-action" onClick={() => void mutateTodo({ action: "clear" })}>
                          Clear done
                        </button>
                      </div>
                    )}

                    {group.todos.length === 0 ? (
                      <p className="bot-panel-empty">
                        No shared tasks yet. Bots can also update this list directly.
                      </p>
                    ) : (
                      <ul className="bot-group-todo-list">
                        {group.todos.map((t) => (
                          <li key={t.id} className={classNames("bot-group-todo-item", t.done && "done")}>
                            <label>
                              <input
                                type="checkbox"
                                checked={t.done}
                                disabled={todoBusy}
                                onChange={(e) => void mutateTodo({ action: "check", id: t.id, done: e.target.checked })}
                              />
                              <span>{t.text}</span>
                            </label>
                            <button
                              type="button"
                              className="bot-mem-forget"
                              onClick={() => void mutateTodo({ action: "remove", id: t.id })}
                              aria-label="Remove todo"
                            >
                              <Trash2 size={11} />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {detailsTab === "memory" && (
                  <BotMemoryPanel
                    target={{ kind: "group", groupId: group.id, groupName: group.name }}
                    refreshToken={memoryRefresh}
                  />
                )}

                {detailsTab === "workspace" && (
                  <BotWorkspacePanel
                    sessionId={sessionId}
                    cwd={group.cwd}
                    browserState={liveBrowser ?? detail?.browser}
                    working={working}
                    hideBrowserTab
                    tab={workspaceTab === "browser" ? "files" : workspaceTab}
                    onTabChange={setWorkspaceTab}
                    checkpoints={detail?.checkpoints}
                    diffRefreshToken={diffToken}
                    onSendReviewNotes={async (notes) => {
                      if (!notes.length) return;
                      const body = notes.map((n) => `- **${n.file}:${n.lineLabel}**\n\`\`\`\n${n.quote}\n\`\`\`\n${n.comment}`).join("\n\n");
                      await sendMessage(`Review notes on current diff:\n\n${body}`);
                    }}
                    onToast={(msg, kind) => {
                      if (kind === "error") setSendError(msg);
                      else setStatusNotice(msg);
                    }}
                    onEnsureSession={resolveUploadSid}
                    onBrowserStateChange={setLiveBrowser}
                    onContinueBrowser={() => {
                      if (!working) void sendMessage("I finished in the built-in browser — please inspect the page and continue.");
                    }}
                    onSnapBrowserToChat={(screenshotPath) => {
                      setAttachments((prev) => [
                        ...prev,
                        { id: `snap-${Date.now()}`, kind: "image", name: baseName(screenshotPath), path: screenshotPath },
                      ]);
                      composerRef.current?.focus();
                    }}
                  />
                )}
                </AnimatedView>
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
