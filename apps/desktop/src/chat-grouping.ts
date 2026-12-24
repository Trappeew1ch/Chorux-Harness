import type { ChatMessage, Checkpoint, LiveTool, RunProgress } from "./types";

type ToolResultPart = Extract<ChatMessage["parts"][number], { type: "tool_result" }>;

export const STANDALONE_ASSISTANT_KINDS = new Set([
  "compact-summary",
  "orchestration",
  "dot_call_summary",
  "dot_voice_note",
  "approval-decision",
  "proactive_update",
  "proactive_intro",
  "worker_routine_report",
  "routine_attention",
]);

export interface CasualStep {
  key: string;
  kind: "thinking" | "tool";
  name: string;
  input?: unknown;
  label: string;
  liveLabel?: string;
  isError?: boolean;
  live?: boolean;
  thinkingText?: string;
  toolResult?: ToolResultPart;
  liveTool?: LiveTool;
}

export type CasualViewItem =
  | { kind: "message"; message: ChatMessage; index: number; isLastUser?: boolean }
  | {
      kind: "activity";
      key: string;
      steps: CasualStep[];
      checkpoints: Checkpoint[];
      startAt: number;
      endAt?: number;
      live?: boolean;
      hasTrailingReply?: boolean;
    };

export function isStandaloneAssistantMessage(message: ChatMessage): boolean {
  const kind = message.meta?.kind;
  return typeof kind === "string" && STANDALONE_ASSISTANT_KINDS.has(kind);
}

export function buildCasualView(params: {
  messages: ChatMessage[];
  checkpoints: Checkpoint[];
  liveTools: LiveTool[];
  running: boolean;
  progress?: RunProgress | null;
  stripMarkup: (text: string) => string;
  stepLabel: (name: string, input: unknown, live: boolean) => string;
}): CasualViewItem[] {
  const { messages, checkpoints, liveTools, running, progress, stripMarkup, stepLabel } = params;
  const out: CasualViewItem[] = [];

  type TurnBucket = {
    key: string;
    steps: CasualStep[];
    cps: Checkpoint[];
    startAt?: number;
    endAt?: number;
    trailingAssistant?: { message: ChatMessage; index: number; text: string; hasToolCall: boolean };
  };

  let turn: TurnBucket | null = null;
  let lastUserAt: number | undefined;

  const ensureTurn = (key: string): TurnBucket => {
    if (!turn) turn = { key, steps: [], cps: [], startAt: lastUserAt };
    return turn;
  };
  const noteTime = (bucket: TurnBucket, ts?: number) => {
    if (!ts) return;
    if (bucket.startAt === undefined || ts < bucket.startAt) bucket.startAt = ts;
    if (bucket.endAt === undefined || ts > bucket.endAt) bucket.endAt = ts;
  };
  const demoteTrailingText = (bucket: TurnBucket) => {
    if (!bucket.trailingAssistant) return;
    const prev = bucket.trailingAssistant;
    bucket.trailingAssistant = undefined;
    if (!prev.text) return;
    const preview = prev.text.replace(/\s+/g, " ").trim().slice(0, 72);
    bucket.steps.push({
      key: `note-${prev.message.id}`,
      kind: "thinking",
      name: "Note",
      label: preview.length === 72 ? preview + "…" : preview,
      thinkingText: prev.text,
    });
  };
  const flushTurn = (live: boolean) => {
    if (!turn) return;
    const bucket = turn;
    turn = null;
    if (
      live
      && bucket.trailingAssistant
      && (bucket.trailingAssistant.hasToolCall || liveTools.some((t) => !t.result))
    ) {
      demoteTrailingText(bucket);
    }
    if (bucket.steps.length > 0 || live) {
      out.push({
        kind: "activity",
        key: bucket.key,
        steps: bucket.steps,
        checkpoints: bucket.cps,
        startAt: bucket.startAt ?? progress?.startedAt ?? Date.now(),
        endAt: live ? undefined : bucket.endAt ?? bucket.startAt,
        live,
        hasTrailingReply: Boolean(bucket.trailingAssistant),
      });
    }
    if (bucket.trailingAssistant) {
      out.push({ kind: "message", message: bucket.trailingAssistant.message, index: bucket.trailingAssistant.index });
    }
  };
  const settlePriorReply = (nextKey: string, forceToolNarrationCheck: boolean): TurnBucket => {
    if (turn?.trailingAssistant) {
      if (forceToolNarrationCheck && turn.trailingAssistant.hasToolCall) {
        demoteTrailingText(turn);
      } else if (!turn.trailingAssistant.hasToolCall) {
        flushTurn(false);
      } else {
        demoteTrailingText(turn);
      }
    }
    return ensureTurn(nextKey);
  };

  messages.forEach((message, index) => {
    if (message.meta?.kind === "re-injected-context") return;

    // IMPORTANT: tool_results messages have role === "user" in storage — handle BEFORE role === "user"!
    if (message.meta?.kind === "tool_results") {
      const results = message.parts.filter((p) => p.type === "tool_result" && p.name !== "UpdatePlan") as ToolResultPart[];
      if (!results.length) return;
      const bucket = settlePriorReply(message.id, true);
      noteTime(bucket, message.createdAt);
      bucket.cps.push(...checkpoints.filter((c) => c.turn === message.turn));
      for (const r of results) {
        const toolInput = (r.metadata as Record<string, unknown> | undefined)?.toolInput;
        bucket.steps.push({
          key: `res-${r.id}`,
          kind: "tool",
          name: r.name,
          input: toolInput,
          label: stepLabel(r.name, toolInput, false),
          liveLabel: stepLabel(r.name, toolInput, true),
          isError: Boolean(r.isError),
          toolResult: r,
        });
      }
      return;
    }

    if (isStandaloneAssistantMessage(message)) {
      flushTurn(false);
      out.push({ kind: "message", message, index });
      return;
    }

    if (message.role === "user") {
      if (message.meta?.hidden) {
        flushTurn(false);
        return;
      }
      const text = message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("").trim();
      const hasAttachments = message.parts.some((p) => p.type === "attachment");
      if (!text && !hasAttachments) return;
      flushTurn(false);
      lastUserAt = message.createdAt;
      out.push({ kind: "message", message, index });
      return;
    }

    const thinking = message.parts.filter((p) => p.type === "thinking").map((p) => (p as { text: string }).text).join("\n").trim();
    const text = stripMarkup(
      message.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n"),
    ).trim();
    const hasToolCall = message.parts.some((p) => p.type === "tool_call");
    const hasAttachments = message.parts.some((p) => p.type === "attachment");

    const bucket = (text || hasAttachments)
      ? settlePriorReply(message.id, false)
      : ensureTurn(message.id);

    if (thinking) {
      noteTime(bucket, message.createdAt);
      bucket.steps.push({
        key: `think-${message.id}`,
        kind: "thinking",
        name: "Thinking",
        label: "Thinking",
        thinkingText: thinking,
      });
    }
    if (text || hasAttachments) {
      noteTime(bucket, message.createdAt);
      bucket.trailingAssistant = { message, index, text, hasToolCall };
    }
  });

  const visibleLiveTools = liveTools.filter((t) => t.name !== "UpdatePlan");
  if (visibleLiveTools.length > 0 || running) {
    const key = visibleLiveTools[0] ? `live-${visibleLiveTools[0].id}` : `live-${progress?.startedAt ?? Date.now()}`;
    const bucket = visibleLiveTools.length > 0 ? settlePriorReply(key, true) : ensureTurn(key);
    for (const t of visibleLiveTools) {
      noteTime(bucket, t.startedAt);
      bucket.steps.push({
        key: `live-${t.id}`,
        kind: "tool",
        name: t.name,
        input: t.input,
        label: stepLabel(t.name, t.input, false),
        liveLabel: stepLabel(t.name, t.input, true),
        isError: Boolean(t.result?.isError),
        live: !t.result,
        liveTool: t,
      });
    }
    if (progress?.startedAt) noteTime(bucket, progress.startedAt);
  }
  flushTurn(running);

  for (let i = out.length - 1; i >= 0; i--) {
    const item = out[i];
    if (item.kind === "message" && item.message.role === "user") {
      item.isLastUser = true;
      break;
    }
  }
  return out;
}
