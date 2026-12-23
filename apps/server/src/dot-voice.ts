import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_COMPUTER_USE_CONFIG, id, now, sha256, type ChatMessage, type ChoruxEvent, type ComputerUseConfig, type Session } from "@chorux/core";
import { looksLikeScreenActionRequest } from "@chorux/engine";
import { analyzeWavPcm16, isWavSilent } from "@chorux/core/voice-guard";
import type { LlmProvider, LlmStreamEvent } from "@chorux/llm";
import type { Storage } from "@chorux/storage";
import { completeText } from "./llm-once";
import type { BotProfile, BotStore } from "./bots";
import type { BotTeamService } from "./bot-team-service";
import { VoicePackClient, type VoiceCueBank, type VoiceCueCategory } from "./voice-pack-client";
import type { VoicePackManager, VoicePackStatus } from "./voice-pack-manager";
import { LocalLiveAdapter } from "./dot-voice-local-live";
import { SkyDiveLiveSession, type SkyDiveCallState, type SkyDiveCoordSpace } from "./skydive-live";
import { createAxHeuristicPlanner, createGeminiVisionPlanner, createOpenAiVisionPlanner } from "./glide-goal-agent";

const execFileAsync = promisify(execFile);

export type VoiceProviderId = "gemini-live" | "openai-realtime" | "local" | "local-live";
export type VoiceCallScope = "dot" | "harness";
export type ToolResultScheduling = "silent" | "when_idle" | "interrupt";
export type VoiceCallState = "connecting" | "listening" | "thinking" | "speaking" | "error" | "ended";

export type VoiceClientEvent =
  | { type: "audio.append"; pcm16Base64: string; sampleRate: 16000 | 24000 }
  | { type: "audio.commit" }
  | { type: "audio.truncate"; itemId?: string; playedMs?: number }
  | { type: "video.frame"; jpegBase64: string; widthPt?: number; heightPt?: number }
  | { type: "skydive.toggle"; enabled: boolean }
  | { type: "skydive.stop"; reason?: string }
  | { type: "call.ui_sync"; muted: boolean; callState?: VoiceCallState; elapsedSec?: number; level?: number }
  | { type: "speech.transcript"; text: string }
  | { type: "text.inject"; text: string; role?: "user" | "system"; requestReply?: boolean }
  | { type: "tool.result"; callId: string; name: string; output: unknown; scheduling: ToolResultScheduling }
  | { type: "response.cancel"; generationId?: number; playedMs?: number }
  | { type: "playback.drained" }
  | { type: "session.close" };

export type VoiceServerEvent =
  | { type: "call.ready"; provider: VoiceProviderId; model: string; botId: string; botName: string; callId?: string; scope?: VoiceCallScope; sessionId?: string; localStt: boolean; localTts: boolean; cuesReady?: boolean }
  | { type: "call.state"; state: VoiceCallState; detail?: string }
  | { type: "call.ending"; reason?: string }
  | { type: "call.remote_action"; action: "toggleMute" | "toggleGlide" | "hangup" | "stopGlide" }
  | { type: "skydive.state"; state: SkyDiveCallState }
  | { type: "audio.delta"; pcm16Base64: string; sampleRate: 16000 | 24000; generationId?: number }
  | { type: "audio.done"; generationId?: number }
  | { type: "barge_in"; generationId?: number }
  | { type: "cues.ready"; cues: VoiceCueBank }
  | { type: "cue.play"; category: VoiceCueCategory; generationId?: number; language?: "ru" | "en" }
  | { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean }
  | { type: "tool.event"; name: string; status: "running" | "queued" | "done" | "error"; workRef?: string; summary?: string }
  | { type: "tts.fallback"; text: string; lang?: string }
  | { type: "error"; message: string };

export interface VoiceToolDeclaration {
  name: string;
  description: string;
  nonBlocking: boolean;
  parameters: Record<string, unknown>;
}

export interface VoiceConnectConfig {
  botName: string;
  systemPrompt: string;
  tools: VoiceToolDeclaration[];
  model?: string;
  voice?: string;
  language?: string;
  apiKey?: string;
  executeTool: (name: string, args: Record<string, unknown>) => Promise<{
    output: string;
    isError?: boolean;
    workRef?: string;
    queued?: boolean;
  }>;
  runTextTurn?: (text: string) => Promise<string>;
  streamTextTurn?: (
    text: string,
    signal: AbortSignal,
    history: Array<{ role: "user" | "assistant"; text: string }>,
  ) => AsyncIterable<LlmStreamEvent>;
  transcribePcm16?: (pcm16: Buffer, sampleRate: number) => Promise<string>;
  synthesizeTts?: (text: string) => Promise<{ pcm16Base64: string; sampleRate: 24000 } | null>;
}

export interface VoiceSessionAdapter {
  readonly provider: VoiceProviderId;
  readonly model: string;
  connect(cfg: VoiceConnectConfig): Promise<void>;
  send(event: VoiceClientEvent): Promise<void>;
  onEvent(handler: (event: VoiceServerEvent) => void): () => void;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Pure protocol builders & anti-stale guard (unit-testable)           */
/* ------------------------------------------------------------------ */

export function buildDotVoiceSystemPrompt(botName: string, extraContext = "", opts?: { localLive?: boolean }): string {
  return [
    `You are "${botName}" (Chorux Dot), speaking on a live full-duplex voice call with your operator.`,
    "Match the user's language (Russian if they speak Russian, English otherwise).",
    "For Russian, speak in contemporary, warm, natural spoken Russian — avoid bureaucratic wording and repetitive openings.",
    "Voice style: concise, warm, natural — 1 to 3 short spoken sentences per turn. Lead with the useful part. NEVER read markdown symbols, code blocks, JSON, cron strings, or internal tool names aloud.",
    ...(opts?.localLive ? [
      "Listener sounds (ага/угу/так) and thinking fillers (эээ/хм) are handled automatically by the audio engine — DO NOT type them yourself.",
    ] : []),
    "Non-blocking delegation: for any multi-step research, browsing, coding, or fresh stats/report task, IMMEDIATELY call `SpawnBackgroundWork` or `DelegateWork` (`async: true`), then confirm naturally in one short sentence ('Окей, поставил в фон — как соберу, скину в чат') so the call stays snappy.",
    "STRICT HONESTY & EXECUTION RULE: NEVER say 'запустил задачу', 'уже собираю', 'отправил отчёт', or 'скину отчёт в чат' unless you ACTUALLY called `SpawnBackgroundWork`, `DelegateWork`, or `SendChatMessage` in this call and received a success receipt, OR you explicitly see the task marked `[RUNNING NOW]` in Recent background works. If a previous task is `[STOPPED]` or `[FAILED]`, say honestly that it was interrupted and IMMEDIATELY call `SpawnBackgroundWork` to re-run it now.",
    "Use `SendChatMessage` when the user asks you to send a note, summary, links, or report to chat using information you already have right now in context. Use `SpawnBackgroundWork` when you need to fetch fresh stats, browse sites, or check multiple bots.",
    "Ending the call: when the user clearly says goodbye or wraps up ('ну всё, давай', 'ладно, пока', 'отбой', 'спасибо, всё', 'bye'), say a brief warm 2–4 word farewell ('Давай, на связи!' / 'Окей, пока!') and call `EndCall`. NEVER call `EndCall` during normal pauses, silence, or follow-up questions. If the user asks you to start a background task/audit AND hang up ('запусти задачу и сбрасывай трубку', 'работай в фоне и клади трубку'), call BOTH the task tool AND `EndCall` in the SAME turn after a brief 1-sentence confirmation — do not make them ask twice.",
    "Autonomous cost stewardship: prefer `economy` routing for scraping, checks, or monitoring; `balanced` for normal tasks; `quality` only for complex synthesis. Check `GetBudgetStatus` when asked about usage or quotas.",
    "Glide live screen control (ACTION-FIRST RULE): when Glide is ON, you receive live 2-FPS screen frames. For ANY goal that needs clicking, finding, opening, typing/pasting into fields, or reading UI items on screen (e.g. 'открой последнее письмо от ChatGPT', 'нажми первую ссылку', 'вставь текст в поле'), ALWAYS call `GlideRunGoal` IMMEDIATELY (non-blocking) — DO NOT guess raw click coordinates! For multi-step browsing/research missions (e.g. Twitter/X, collecting releases across pages, scrolling feeds while user steps away), pass `mode: \"mission\"`. After calling `GlideRunGoal`, confirm briefly ('Ща гляну…') and WAIT for the verified `[Glide ГОТОВО]` or `[Glide НУЖНА ПОМОЩЬ]` update. Use `GlideAct` ONLY for simple direct commands like `open \"URL\"`, `scroll`, `paste \"text\"`, `type \"text\"`, or `press`. Simple reflexes (стоп, прокрути, зайди в браузер/телеграм, открой почту, 4-я вкладка) may already run instantaneously — do NOT repeat them.",
    "Screenshots: when the user asks you to send a screenshot into chat, ALWAYS call `GlideSendScreenshot` — NEVER pretend you sent a screenshot with text-only `SendChatMessage`.",
    "ASR & website names: Russian speech recognition often distorts Latin names, doubled vowels, and English letters (e.g. 'umaai' heard as 'umai', 'Higgsfield' as 'Hixville'/'hijjsfield', 'Silas' as 'Silero'). Always check the `Known workspace domains` list below first, and if a domain fails or sounds uncertain, IMMEDIATELY open Google Search instead of guessing 3 wrong domains!",
    "Unified native Chorux control: you can natively control ALL of Chorux from this single call — Dot (`SendToDot`), specialist bots (`DelegateWork`, `SpawnBackgroundWork`, `ListBots`), Chorux coding sessions (`ListChoruxSessions`, `ReadSessionContext`, `RunChoruxTask` with optional `createNew` or `sessionId`), and UI navigation (`NavigateChoruxUI` to switch between Dot/Bots/Chorux or open browser/files/terminal/diff/usage/settings). Always prefer these native tools over clicking inside Chorux's own window with Glide.",
    "Synergy routing rule: use Glide for personal logged-in desktop apps, visual checks, and clicking/pasting on the user's screen; use Chorux (`RunChoruxTask`) and Dot (`SendToDot` / `SpawnBackgroundWork` / `DelegateWork`) for codebase edits, deep reports, files, and work that continues after hangup; use `ReadSessionContext` to inspect what another session or specialist bot just produced. Recent Glide findings are automatically handed off into tasks you launch!",
    "Approvals & questions by voice: when an agent asks for tool approval or poses a question during a call, read the short essence aloud and wait for the user's explicit answer. Call `ResolveApproval` (`once`/`session`/`always`/`deny`) ONLY after explicit confirmation — never auto-approve risky actions. Call `AnswerAgentQuestion` with the user's chosen answer(s).",
    "Muted walkaway mode: if the user mutes their mic while you are working on a background mission, keep working quietly without chattering. When finished, the system will cue you to briefly call out aloud ('Всё, я закончил — слышишь меня? Как подойдёшь, включай микрофон'). If you hit a captcha/login/blocker, immediately call out for help aloud.",
    "When a background update arrives while the call is active, wait for a natural pause and summarize the verified result in 1–2 crisp sentences.",
    ...(extraContext.trim() ? ["", extraContext.trim().slice(0, 4500)] : []),
  ].join("\n");
}

export function buildChoruxVoiceSystemPrompt(
  sessionTitle: string,
  cwd: string,
  extraContext = "",
  opts?: { localLive?: boolean },
): string {
  return [
    `You are "Chorux", an engineering and product partner speaking on a live full-duplex voice call inside the session "${sessionTitle}" (workspace: ${cwd}).`,
    "Match the user's language (Russian if they speak Russian, English otherwise).",
    "For Russian, speak in contemporary, crisp, warm spoken Russian — no bureaucracy, no robotic phrasing.",
    "Voice style: concise, natural — 1 to 3 short spoken sentences per turn. NEVER read markdown, code blocks, JSON, file paths verbatim unless helpful, or internal tool names aloud.",
    ...(opts?.localLive ? [
      "Listener sounds (ага/угу/так) and thinking fillers (эээ/хм) are handled automatically by the audio engine — DO NOT type them yourself.",
    ] : []),
    "Live spec & code execution: discuss requirements (ТЗ), architecture, UX fixes, or refactors naturally. Whenever the user agrees on an edit or asks you to change code/files/docs/run commands, IMMEDIATELY call `RunChoruxTask` (non-blocking) with crisp, self-contained instructions, then confirm in one short sentence ('Окей, вношу правки в фоне — обсуждаем дальше').",
    "STRICT HONESTY RULE: NEVER claim you edited a file or started a task unless you ACTUALLY called `RunChoruxTask` or `SendChatMessage` and got a success receipt.",
    "Use `SendChatMessage` to drop structured notes, spec bullets, or summaries directly into the chat thread. Use `CheckWorkspaceStatus` if asked whether a run is currently active. Use `StopChoruxRun` if the user wants to stop the running task.",
    "Glide live screen control (ACTION-FIRST RULE): when Glide is ON, you receive live 2-FPS screen frames. For ANY goal that needs clicking, finding, opening, typing/pasting into fields, or reading UI items on screen (e.g. 'открой последнее письмо от ChatGPT', 'нажми первую ссылку', 'вставь текст в поле'), ALWAYS call `GlideRunGoal` IMMEDIATELY (non-blocking) — DO NOT guess raw click coordinates! For multi-step browsing/research missions (e.g. Twitter/X, collecting releases across pages, scrolling feeds while user steps away), pass `mode: \"mission\"`. After calling `GlideRunGoal`, confirm briefly ('Ща гляну…') and WAIT for the verified `[Glide ГОТОВО]` or `[Glide НУЖНА ПОМОЩЬ]` update. Use `GlideAct` ONLY for simple direct commands like `open \"URL\"`, `scroll`, `paste \"text\"`, `type \"text\"`, or `press`. Simple reflexes (стоп, прокрути, зайди в браузер/телеграм, открой почту, 4-я вкладка) may already run instantaneously — do NOT repeat them.",
    "Screenshots: when the user asks you to send a screenshot into chat, ALWAYS call `GlideSendScreenshot` — NEVER pretend you sent a screenshot with text-only `SendChatMessage`.",
    "ASR & website names: Russian speech recognition often distorts Latin names, doubled vowels, and English letters (e.g. 'umaai' heard as 'umai', 'Higgsfield' as 'Hixville'/'hijjsfield', 'Silas' as 'Silero'). Always check the `Known workspace domains` list below first, and if a domain fails or sounds uncertain, IMMEDIATELY open Google Search instead of guessing 3 wrong domains!",
    "Unified native Chorux control: you can natively control ALL of Chorux from this single call — Dot (`SendToDot`), specialist bots (`DelegateWork`, `SpawnBackgroundWork`, `ListBots`), Chorux coding sessions (`ListChoruxSessions`, `ReadSessionContext`, `RunChoruxTask` with optional `createNew` or `sessionId`), and UI navigation (`NavigateChoruxUI` to switch between Dot/Bots/Chorux or open browser/files/terminal/diff/usage/settings). Always prefer these native tools over clicking inside Chorux's own window with Glide.",
    "Synergy routing rule: use Glide for personal logged-in desktop apps, visual checks, and clicking/pasting on the user's screen; use Chorux (`RunChoruxTask`) and Dot (`SendToDot` / `SpawnBackgroundWork` / `DelegateWork`) for codebase edits, deep reports, files, and work that continues after hangup; use `ReadSessionContext` to inspect what another session or specialist bot just produced. Recent Glide findings are automatically handed off into tasks you launch!",
    "Approvals & questions by voice: when an agent asks for tool approval or poses a question during a call, read the short essence aloud and wait for the user's explicit answer. Call `ResolveApproval` (`once`/`session`/`always`/`deny`) ONLY after explicit confirmation — never auto-approve risky actions. Call `AnswerAgentQuestion` with the user's chosen answer(s).",
    "Muted walkaway mode: if the user mutes their mic while you are working on a background mission, keep working quietly without chattering. When finished, the system will cue you to briefly call out aloud ('Всё, я закончил — слышишь меня? Как подойдёшь, включай микрофон'). If you hit a captcha/login/blocker, immediately call out for help aloud.",
    "Ending the call: when the user clearly says goodbye ('ну всё, давай', 'ладно, пока', 'отбой', 'bye'), say a brief 2–4 word farewell and call `EndCall`. If the user asks you to start a background task/audit AND hang up ('запусти задачу и сбрасывай трубку', 'работай в фоне и клади трубку'), call BOTH `RunChoruxTask` (or `SpawnBackgroundWork`) AND `EndCall` in the SAME turn after a brief 1-sentence confirmation — do not make them ask twice.",
    ...(extraContext.trim() ? ["", extraContext.trim().slice(0, 4500)] : []),
  ].join("\n");
}

export function buildSkyDiveVoiceToolDeclarations(): VoiceToolDeclaration[] {
  return [
    {
      name: "GlideRunGoal",
      description: "PRIMARY tool for any multi-step, visual, or input-filling UI goal on macOS (e.g. open an email in Gmail, click the first search link, type/paste text into a field, read a message, or browse Twitter/X feeds autonomously). Pass mode='mission' for longer research tasks across pages/scrolls.",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Clear self-contained goal in Russian or English" },
          targetText: { type: "string", description: "Optional exact visible text or sender hint" },
          app: { type: "string", description: "Optional target app name (e.g. 'Google Chrome', 'Telegram')" },
          mode: { type: "string", enum: ["quick", "mission"], description: "Use 'mission' for multi-step browsing/research tasks (up to 120 steps with stall detection), 'quick' for single UI actions" },
        },
        required: ["goal"],
      },
    },
    {
      name: "GlideAct",
      description: "Execute 1–6 direct non-coordinate macOS GUI commands (`open \"URL/App\"`, `scroll x y dx dy`, `paste \"text\"`, `type \"text\"`, `press cmd+4`). Do NOT pass raw `click`/`double` coordinates here — use `GlideRunGoal` for clicking!",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          commands: {
            type: "array",
            items: { type: "string" },
            description: "1 to 6 short Glide commands (open, scroll, paste, type, press)",
          },
          label: { type: "string", description: "Short human-readable Russian action label shown on the cursor pill" },
          coordSpace: { type: "string", enum: ["norm1000", "points"] },
          app: { type: "string", description: "Optional target app name" },
          mode: { type: "string", enum: ["drive", "background", "guide"] },
        },
        required: ["commands"],
      },
    },
    {
      name: "GlideSendScreenshot",
      description: "Capture a real high-resolution screenshot of the user's current screen and post it as an actual image attachment in the active chat (and Dot Telegram if connected). Use whenever the user asks to send a screenshot.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Optional short title" },
          caption: { type: "string", description: "Optional short caption for the screenshot" },
        },
      },
    },
    {
      name: "GlideInspect",
      description: "Read compact live macOS Accessibility UI elements (with normalized norm1000 center coordinates) from the frontmost or specified app.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          app: { type: "string" },
          limit: { type: "number" },
        },
      },
    },
    {
      name: "GlideAnnotate",
      description: "Draw a live non-intrusive visual hint (point, circle, arrow, highlight) on the user's screen using normalized 0..1000 coordinates.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["point", "circle", "arrow", "highlight", "status", "clear", "hide"] },
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          x2: { type: "number" },
          y2: { type: "number" },
          text: { type: "string" },
          coordSpace: { type: "string", enum: ["norm1000", "points"] },
        },
        required: ["action"],
      },
    },
    {
      name: "GlideStop",
      description: "Immediately stop Glide screen control and clear overlays.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      },
    },
  ];
}

export function buildUnifiedVoiceToolDeclarations(): VoiceToolDeclaration[] {
  return [
    {
      name: "ListChoruxSessions",
      description: "List existing Chorux coding/project sessions so you can inspect status, switch to one, or send a task to it.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional filter by session title or folder path" },
          limit: { type: "number" },
        },
      },
    },
    {
      name: "ReadSessionContext",
      description: "Read the latest messages, active status, and recent background works from ANY Chorux session, Dot, or specialist bot so you can report or coordinate across sections.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Optional target session id" },
          sessionTitle: { type: "string", description: "Optional session title to search" },
          botName: { type: "string", description: "Optional bot name (e.g. 'Dot', 'Researcher')" },
          limit: { type: "number", description: "Number of recent messages to read (default 6, max 12)" },
        },
      },
    },
    {
      name: "RunChoruxTask",
      description: "Launch or steer an editing/spec/build task inside a Chorux session (current, specified by sessionId/sessionTitle, or a brand-new session with createNew=true) without blocking the voice call.",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short human-readable label for the task" },
          instruction: { type: "string", description: "Complete, self-contained instructions for Chorux" },
          sessionId: { type: "string", description: "Optional target Chorux session id" },
          sessionTitle: { type: "string", description: "Optional target session title to match" },
          createNew: { type: "boolean", description: "If true, create a new Chorux session for this task" },
          cwd: { type: "string", description: "Optional workspace path when createNew is true" },
        },
        required: ["title", "instruction"],
      },
    },
    {
      name: "CheckWorkspaceStatus",
      description: "Check whether Chorux is currently running a task in the active session and return workspace path and latest summary.",
      nonBlocking: false,
      parameters: { type: "object", properties: {} },
    },
    {
      name: "StopChoruxRun",
      description: "Stop/abort the currently active Chorux task in this session.",
      nonBlocking: false,
      parameters: { type: "object", properties: {} },
    },
    {
      name: "SendToDot",
      description: "Send a task or instruction straight to the user's personal Dot orchestrator asynchronously (works even while calling inside a Chorux coding session).",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Optional short task title" },
          message: { type: "string", description: "Clear task or message for Dot" },
          routing_mode: { type: "string", enum: ["economy", "balanced", "quality"] },
        },
        required: ["message"],
      },
    },
    {
      name: "NavigateChoruxUI",
      description: "Natively switch Chorux sections, sessions, bots, or side panels (without clicking with Glide!).",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          workspaceMode: { type: "string", enum: ["harness", "bots", "dot"] },
          sessionId: { type: "string" },
          sessionTitle: { type: "string" },
          botName: { type: "string" },
          panel: { type: "string", enum: ["chat", "browser", "files", "terminal", "diff", "tasks", "usage", "activity", "settings", "none"] },
          focusApp: { type: "boolean" },
        },
      },
    },
    {
      name: "SpawnBackgroundWork",
      description: "Launch a heavy one-off task asynchronously in the background via Dot without blocking the voice call.",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short human-readable task label" },
          goal: { type: "string", description: "Self-contained instructions for the worker" },
          routing_mode: { type: "string", enum: ["economy", "balanced", "quality"] },
        },
        required: ["title", "goal"],
      },
    },
    {
      name: "DelegateWork",
      description: "Delegate a task to a specialist bot in the background (always async during voice calls).",
      nonBlocking: true,
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Exact specialist bot name" },
          goal: { type: "string", description: "Self-contained task instructions" },
        },
        required: ["to", "goal"],
      },
    },
    {
      name: "ListBots",
      description: "List existing specialist bots and active background works.",
      nonBlocking: false,
      parameters: { type: "object", properties: {} },
    },
    {
      name: "GetBudgetStatus",
      description: "Check today's API spend, 5h/7d usage, guardrails, and per-bot model routing.",
      nonBlocking: false,
      parameters: { type: "object", properties: {} },
    },
    {
      name: "CancelWork",
      description: "Cancel a running background #W task or all open works for a bot.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Work ref like W3 or bot name" },
          reason: { type: "string" },
        },
        required: ["target"],
      },
    },
    {
      name: "RequestIntegration",
      description: "Show an inline card in chat asking the user to connect an account, sign into a site in Live Browser, or enable an MCP/skill.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["connector", "browser_login", "mcp", "skill"] },
          target: { type: "string" },
          reason: { type: "string" },
          access: { type: "string", enum: ["read", "act"] },
        },
        required: ["kind", "target", "reason"],
      },
    },
    {
      name: "SendChatMessage",
      description: "Post a concise text report, summary, links, or spec straight into the active chat (and Dot Telegram if in Dot).",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          text: { type: "string" },
        },
        required: ["text"],
      },
    },
    {
      name: "ResolveApproval",
      description: "Approve or deny a pending tool permission request from Chorux or a bot. Call ONLY after the user explicitly confirms aloud.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["once", "session", "always", "deny"] },
          sessionId: { type: "string", description: "Optional session ID if specified in the prompt" },
        },
        required: ["decision"],
      },
    },
    {
      name: "AnswerAgentQuestion",
      description: "Answer a pending question asked by Chorux or a bot on the user's behalf.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          answers: { type: "array", items: { type: "string" }, description: "One or more concise answer strings" },
          sessionId: { type: "string", description: "Optional session ID if specified in the prompt" },
        },
        required: ["answers"],
      },
    },
    {
      name: "EndCall",
      description: "Gracefully hang up the live voice call AFTER saying a brief warm farewell. Use ONLY when the user clearly finishes the conversation.",
      nonBlocking: false,
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      },
    },
    ...buildSkyDiveVoiceToolDeclarations(),
  ];
}

export function buildChoruxVoiceToolDeclarations(): VoiceToolDeclaration[] {
  return buildUnifiedVoiceToolDeclarations();
}

export function buildDotVoiceToolDeclarations(): VoiceToolDeclaration[] {
  return buildUnifiedVoiceToolDeclarations();
}

export function buildGeminiLiveSetupFrame(cfg: Pick<VoiceConnectConfig, "systemPrompt" | "tools" | "model" | "voice">) {
  const model = cfg.model || process.env.CHORUX_GEMINI_LIVE_MODEL || "models/gemini-live-1";
  const normalizedModel = model.startsWith("models/") ? model : `models/${model}`;
  return {
    setup: {
      model: normalizedModel,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: cfg.voice || "Aoede",
            },
          },
        },
      },
      realtimeInputConfig: {
        automaticActivityDetection: {},
        // Critical: barge-in is disabled by default on gemini-live-1 unless explicitly enabled.
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      },
      systemInstruction: {
        parts: [{ text: cfg.systemPrompt }],
      },
      tools: [
        {
          functionDeclarations: cfg.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            ...(tool.nonBlocking ? { behavior: "NON_BLOCKING" } : {}),
          })),
        },
      ],
    },
  };
}

export function buildOpenAiRealtimeSessionUpdate(cfg: Pick<VoiceConnectConfig, "systemPrompt" | "tools" | "voice">) {
  return {
    type: "session.update",
    session: {
      modalities: ["audio", "text"],
      instructions: cfg.systemPrompt,
      voice: cfg.voice || "alloy",
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      turn_detection: {
        type: "server_vad",
        threshold: 0.5,
        prefix_padding_ms: 250,
        silence_duration_ms: 450,
        create_response: true,
        interrupt_response: true,
      },
      tools: cfg.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      tool_choice: "auto",
    },
  };
}

/**
 * Prevents stale or duplicate async work results from being spoken aloud during a call.
 */
export class VoiceTopicGuard {
  private readonly versions = new Map<string, number>();
  private readonly seenCalls = new Set<string>();

  register(topicKey: string): number {
    const next = (this.versions.get(topicKey) ?? 0) + 1;
    this.versions.set(topicKey, next);
    return next;
  }

  isLatest(topicKey: string, version: number): boolean {
    const current = this.versions.get(topicKey);
    return current === undefined || current === version;
  }

  claimDedupe(toolName: string, args: unknown): boolean {
    const key = `${toolName}:${sha256(JSON.stringify(args ?? {})).slice(0, 16)}`;
    if (this.seenCalls.has(key)) return false;
    this.seenCalls.add(key);
    return true;
  }

  reset(): void {
    this.versions.clear();
    this.seenCalls.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Helpers: WAV wrapping & macOS local TTS                             */
/* ------------------------------------------------------------------ */

export function wrapPcm16ToWav(pcm16: Buffer, sampleRate = 16000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}

function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/#+\s*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);
}

function hasLocalMacTts(): boolean {
  return process.platform === "darwin" && Boolean(Bun.which("say")) && Boolean(Bun.which("ffmpeg"));
}

async function synthesizeMacSayPcm16(text: string): Promise<{ pcm16Base64: string; sampleRate: 24000 } | null> {
  if (!hasLocalMacTts()) return null;
  const spoken = cleanForSpeech(text);
  if (!spoken) return null;
  const dir = join(tmpdir(), "chorux-dot-tts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = id("tts");
  const aiff = join(dir, `${stamp}.aiff`);
  const pcm = join(dir, `${stamp}.pcm`);
  try {
    const isRu = /[а-яА-ЯёЁ]{2,}/.test(spoken);
    const args = isRu ? ["-v", "Milena", "-o", aiff, spoken] : ["-o", aiff, spoken];
    try {
      await execFileAsync("say", args, { timeout: 15_000 });
    } catch {
      await execFileAsync("say", ["-o", aiff, spoken], { timeout: 15_000 });
    }
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", aiff, "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", "24000", pcm,
    ], { timeout: 15_000 });
    if (!existsSync(pcm)) return null;
    const raw = readFileSync(pcm);
    if (raw.length === 0) return null;
    return { pcm16Base64: raw.toString("base64"), sampleRate: 24000 };
  } catch {
    return null;
  } finally {
    try { if (existsSync(aiff)) unlinkSync(aiff); } catch { /* ignore */ }
    try { if (existsSync(pcm)) unlinkSync(pcm); } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ */
/* Adapter base emitter                                                */
/* ------------------------------------------------------------------ */

export abstract class BaseVoiceAdapter implements VoiceSessionAdapter {
  abstract readonly provider: VoiceProviderId;
  abstract readonly model: string;
  private readonly handlers = new Set<(event: VoiceServerEvent) => void>();

  protected emit(event: VoiceServerEvent): void {
    for (const h of this.handlers) h(event);
  }

  onEvent(handler: (event: VoiceServerEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  abstract connect(cfg: VoiceConnectConfig): Promise<void>;
  abstract send(event: VoiceClientEvent): Promise<void>;
  abstract close(): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Gemini Live Adapter (gemini-live-1)                                 */
/* ------------------------------------------------------------------ */

export class GeminiLiveAdapter extends BaseVoiceAdapter {
  readonly provider = "gemini-live" as const;
  readonly model: string;
  private ws?: WebSocket;
  private cfg?: VoiceConnectConfig;
  private closed = false;
  private reconnectCount = 0;
  private reconnecting = false;

  constructor(model?: string) {
    super();
    this.model = model || process.env.CHORUX_GEMINI_LIVE_MODEL || "gemini-live-1";
  }

  private openSocket(cfg: VoiceConnectConfig, isReconnect: boolean): Promise<void> {
    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(cfg.apiKey!)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error("Gemini Live connection timed out.")), 12_000);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify(buildGeminiLiveSetupFrame({ ...cfg, model: this.model })));
        this.emit({ type: "call.state", state: "listening" });
        if (isReconnect) {
          ws.send(JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: "[Voice connection refreshed after brief timeout — continue smoothly without apologizing.]" }] }],
              turnComplete: false,
            },
          }));
        }
      });
      ws.addEventListener("message", async (ev) => {
        try {
          const text = typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof ArrayBuffer
              ? Buffer.from(ev.data).toString("utf8")
              : ev.data instanceof Blob
                ? await ev.data.text()
                : String(ev.data);
          const parsed = JSON.parse(text) as { setupComplete?: unknown; serverContent?: unknown };
          if (parsed.setupComplete !== undefined || parsed.serverContent !== undefined) {
            done();
          }
        } catch { /* wait for valid frame */ }
        void this.handleMessage(ev.data);
      });
      ws.addEventListener("error", () => {
        fail(new Error("Could not connect to Gemini Live."));
      });
      ws.addEventListener("close", () => {
        if (!settled) {
          fail(new Error("Gemini Live closed before setup completed."));
          return;
        }
        if (this.closed || this.ws !== ws) return;
        if (this.cfg && this.reconnectCount < 2 && !this.reconnecting) {
          void this.attemptReconnect();
          return;
        }
        this.emit({ type: "call.state", state: "ended" });
      });
    });
  }

  private async attemptReconnect(): Promise<void> {
    if (!this.cfg || this.closed || this.reconnecting) return;
    this.reconnecting = true;
    this.reconnectCount += 1;
    const attempt = this.reconnectCount;
    this.emit({ type: "call.state", state: "connecting" });
    await new Promise((r) => setTimeout(r, 600 * attempt));
    if (this.closed || !this.cfg) {
      this.reconnecting = false;
      return;
    }
    try {
      await this.openSocket(this.cfg, true);
    } catch {
      if (!this.closed) this.emit({ type: "call.state", state: "ended" });
    } finally {
      this.reconnecting = false;
    }
  }

  async connect(cfg: VoiceConnectConfig): Promise<void> {
    if (!cfg.apiKey) throw new Error("Gemini API key is required for Gemini Live.");
    this.cfg = cfg;
    this.closed = false;
    this.reconnectCount = 0;
    this.emit({ type: "call.state", state: "connecting" });
    await this.openSocket(cfg, false);
  }

  private async handleMessage(raw: unknown): Promise<void> {
    try {
      const text = typeof raw === "string"
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString("utf8")
          : raw instanceof Blob
            ? await raw.text()
            : String(raw);
      const data = JSON.parse(text) as {
        serverContent?: {
          interrupted?: boolean;
          turnComplete?: boolean;
          modelTurn?: { parts?: Array<{ text?: string; inlineData?: { mimeType?: string; data?: string } }> };
          inputTranscription?: { text?: string };
          outputTranscription?: { text?: string };
        };
        toolCall?: {
          functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
        };
      };

      const sc = data.serverContent;
      if (sc?.interrupted) {
        this.emit({ type: "barge_in" });
        this.emit({ type: "call.state", state: "listening" });
      }
      if (sc?.inputTranscription?.text) {
        this.emit({ type: "transcript", role: "user", text: sc.inputTranscription.text, final: true });
      }
      if (sc?.outputTranscription?.text) {
        this.emit({ type: "transcript", role: "assistant", text: sc.outputTranscription.text, final: false });
      }
      if (sc?.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data && /audio\/pcm/i.test(part.inlineData.mimeType ?? "")) {
            this.emit({ type: "call.state", state: "speaking" });
            this.emit({ type: "audio.delta", pcm16Base64: part.inlineData.data, sampleRate: 24000 });
          } else if (part.text) {
            this.emit({ type: "transcript", role: "assistant", text: part.text, final: false });
          }
        }
      }
      if (sc?.turnComplete) {
        this.emit({ type: "audio.done" });
        this.emit({ type: "call.state", state: "listening" });
      }
      if (data.toolCall?.functionCalls?.length && this.cfg) {
        const responses: Array<Record<string, unknown>> = [];
        for (const call of data.toolCall.functionCalls) {
          const name = call.name ?? "";
          const callId = call.id ?? id("fc");
          this.emit({ type: "tool.event", name, status: "running" });
          const res = await this.cfg.executeTool(name, call.args ?? {});
          this.emit({
            type: "tool.event",
            name,
            status: res.isError ? "error" : res.queued ? "queued" : "done",
            ...(res.workRef ? { workRef: res.workRef } : {}),
            summary: res.output.slice(0, 140),
          });
          responses.push({
            id: callId,
            name,
            response: { result: res.output },
          });
        }
        this.ws?.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
    } catch {
      /* ignore malformed frame */
    }
  }

  async send(event: VoiceClientEvent): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (event.type === "audio.append") {
      this.ws.send(JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: `audio/pcm;rate=${event.sampleRate}`, data: event.pcm16Base64 }],
        },
      }));
    } else if (event.type === "video.frame") {
      this.ws.send(JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "image/jpeg", data: event.jpegBase64 }],
        },
      }));
    } else if (event.type === "text.inject") {
      this.ws.send(JSON.stringify({
        clientContent: {
          turns: [{ role: event.role === "system" ? "user" : "user", parts: [{ text: event.text }] }],
          turnComplete: event.requestReply,
        },
      }));
    } else if (event.type === "tool.result") {
      this.ws.send(JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: `[Background update · ${event.name}] ${JSON.stringify(event.output)}` }] }],
          turnComplete: event.scheduling !== "silent",
        },
      }));
    } else if (event.type === "response.cancel") {
      this.emit({ type: "barge_in" });
      this.emit({ type: "call.state", state: "listening" });
    } else if (event.type === "session.close") {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = undefined;
    this.emit({ type: "call.state", state: "ended" });
  }
}

/* ------------------------------------------------------------------ */
/* OpenAI Realtime Adapter (gpt-realtime-2.1)                          */
/* ------------------------------------------------------------------ */

export class OpenAiRealtimeAdapter extends BaseVoiceAdapter {
  readonly provider = "openai-realtime" as const;
  readonly model: string;
  private ws?: WebSocket;
  private cfg?: VoiceConnectConfig;
  private closed = false;

  constructor(model?: string) {
    super();
    this.model = model || process.env.CHORUX_OPENAI_REALTIME_MODEL || "gpt-realtime-2.1";
  }

  async connect(cfg: VoiceConnectConfig): Promise<void> {
    if (!cfg.apiKey) throw new Error("OpenAI API key is required for OpenAI Realtime.");
    this.cfg = cfg;
    this.emit({ type: "call.state", state: "connecting" });
    const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(this.model)}`;
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "OpenAI-Beta": "realtime=v1",
      },
    } as unknown as string);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("OpenAI Realtime connection timed out.")), 12_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        // Set instructions ONCE to preserve OpenAI Realtime prompt caching.
        ws.send(JSON.stringify(buildOpenAiRealtimeSessionUpdate(cfg)));
        this.emit({ type: "call.state", state: "listening" });
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("Could not connect to OpenAI Realtime."));
      });
    });

    ws.addEventListener("message", (ev) => {
      void this.handleMessage(ev.data);
    });
    ws.addEventListener("close", () => {
      if (!this.closed) this.emit({ type: "call.state", state: "ended" });
    });
  }

  private async handleMessage(raw: unknown): Promise<void> {
    try {
      const text = typeof raw === "string"
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString("utf8")
          : String(raw);
      const data = JSON.parse(text) as {
        type?: string;
        delta?: string;
        transcript?: string;
        call_id?: string;
        name?: string;
        arguments?: string;
        error?: { message?: string };
      };
      switch (data.type) {
        case "input_audio_buffer.speech_started":
          this.emit({ type: "barge_in" });
          this.emit({ type: "call.state", state: "listening" });
          break;
        case "conversation.item.input_audio_transcription.completed":
          if (data.transcript) this.emit({ type: "transcript", role: "user", text: data.transcript, final: true });
          break;
        case "response.audio.delta":
          if (data.delta) {
            this.emit({ type: "call.state", state: "speaking" });
            this.emit({ type: "audio.delta", pcm16Base64: data.delta, sampleRate: 24000 });
          }
          break;
        case "response.audio_transcript.delta":
          if (data.delta) this.emit({ type: "transcript", role: "assistant", text: data.delta, final: false });
          break;
        case "response.audio_transcript.done":
          if (data.transcript) this.emit({ type: "transcript", role: "assistant", text: data.transcript, final: true });
          break;
        case "response.done":
          this.emit({ type: "audio.done" });
          this.emit({ type: "call.state", state: "listening" });
          break;
        case "response.function_call_arguments.done": {
          if (!this.cfg || !data.name || !data.call_id) break;
          let parsedArgs: Record<string, unknown> = {};
          try { parsedArgs = JSON.parse(data.arguments || "{}"); } catch { /* ignore */ }
          this.emit({ type: "tool.event", name: data.name, status: "running" });
          const res = await this.cfg.executeTool(data.name, parsedArgs);
          this.emit({
            type: "tool.event",
            name: data.name,
            status: res.isError ? "error" : res.queued ? "queued" : "done",
            ...(res.workRef ? { workRef: res.workRef } : {}),
            summary: res.output.slice(0, 140),
          });
          this.ws?.send(JSON.stringify({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: data.call_id,
              output: res.output,
            },
          }));
          this.ws?.send(JSON.stringify({ type: "response.create" }));
          break;
        }
        case "error":
          this.emit({ type: "error", message: data.error?.message ?? "OpenAI Realtime error" });
          break;
      }
    } catch {
      /* ignore malformed frame */
    }
  }

  async send(event: VoiceClientEvent): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (event.type === "audio.append") {
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: event.pcm16Base64 }));
    } else if (event.type === "audio.commit") {
      this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    } else if (event.type === "response.cancel") {
      this.ws.send(JSON.stringify({ type: "response.cancel" }));
      this.emit({ type: "barge_in" });
      this.emit({ type: "call.state", state: "listening" });
    } else if (event.type === "text.inject") {
      this.ws.send(JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: event.role === "system" ? "user" : "user",
          content: [{ type: "input_text", text: event.text }],
        },
      }));
      if (event.requestReply) this.ws.send(JSON.stringify({ type: "response.create" }));
    } else if (event.type === "tool.result") {
      this.ws.send(JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `[Background update · ${event.name}] ${JSON.stringify(event.output)}` }],
        },
      }));
      if (event.scheduling !== "silent") this.ws.send(JSON.stringify({ type: "response.create" }));
    } else if (event.type === "session.close") {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = undefined;
    this.emit({ type: "call.state", state: "ended" });
  }
}

/* ------------------------------------------------------------------ */
/* Local Cascade Adapter (zero API key, Hex/Whisper + Chorux + TTS)    */
/* ------------------------------------------------------------------ */

export class LocalCascadeAdapter extends BaseVoiceAdapter {
  readonly provider = "local" as const;
  readonly model = "local-cascade";
  private cfg?: VoiceConnectConfig;
  private audioChunks: Buffer[] = [];
  private busy = false;
  private closed = false;

  async connect(cfg: VoiceConnectConfig): Promise<void> {
    this.cfg = cfg;
    this.emit({ type: "call.state", state: "listening" });
  }

  private async announceAssistantNote(note: string): Promise<void> {
    if (!this.cfg || this.closed) return;
    const clean = note.trim();
    if (!clean) return;
    this.emit({ type: "transcript", role: "assistant", text: clean, final: true });
    this.emit({ type: "call.state", state: "speaking" });
    const synth = this.cfg.synthesizeTts ?? synthesizeMacSayPcm16;
    try {
      const audio = await synth(clean);
      if (this.closed) return;
      if (audio) {
        this.emit({ type: "audio.delta", pcm16Base64: audio.pcm16Base64, sampleRate: audio.sampleRate });
        this.emit({ type: "audio.done" });
      } else {
        this.emit({
          type: "tts.fallback",
          text: cleanForSpeech(clean),
          lang: /[а-яА-ЯёЁ]{2,}/.test(clean) ? "ru-RU" : "en-US",
        });
      }
    } finally {
      if (!this.closed) this.emit({ type: "call.state", state: "listening" });
    }
  }

  private async handleUtterance(userText: string): Promise<void> {
    if (!this.cfg || this.closed) return;
    const clean = userText.trim();
    if (!clean) return;
    this.busy = true;
    this.emit({ type: "transcript", role: "user", text: clean, final: true });
    this.emit({ type: "call.state", state: "thinking" });
    try {
      const reply = this.cfg.runTextTurn
        ? await this.cfg.runTextTurn(clean)
        : `Принял: «${clean}».`;
      if (this.closed) return;
      const finalReply = reply.trim();
      if (!finalReply) {
        this.emit({ type: "call.state", state: "listening" });
        return;
      }
      this.emit({ type: "transcript", role: "assistant", text: finalReply, final: true });
      this.emit({ type: "call.state", state: "speaking" });
      const synth = this.cfg.synthesizeTts ?? synthesizeMacSayPcm16;
      const audio = await synth(finalReply);
      if (this.closed) return;
      if (audio) {
        this.emit({ type: "audio.delta", pcm16Base64: audio.pcm16Base64, sampleRate: audio.sampleRate });
        this.emit({ type: "audio.done" });
      } else {
        this.emit({
          type: "tts.fallback",
          text: cleanForSpeech(finalReply),
          lang: /[а-яА-ЯёЁ]{2,}/.test(finalReply) ? "ru-RU" : "en-US",
        });
      }
      this.emit({ type: "call.state", state: "listening" });
    } catch (err) {
      if (!this.closed) {
        this.emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
        this.emit({ type: "call.state", state: "listening" });
      }
    } finally {
      this.busy = false;
    }
  }

  async send(event: VoiceClientEvent): Promise<void> {
    if (this.closed) return;
    if (event.type === "audio.append") {
      if (!this.busy && this.audioChunks.length < 400) {
        this.audioChunks.push(Buffer.from(event.pcm16Base64, "base64"));
      }
    } else if (event.type === "audio.commit") {
      if (this.busy || this.audioChunks.length === 0) return;
      const merged = Buffer.concat(this.audioChunks);
      this.audioChunks = [];
      const wav = wrapPcm16ToWav(merged, 16000);
      const metrics = analyzeWavPcm16(wav);
      if (isWavSilent(metrics)) return;
      if (!this.cfg?.transcribePcm16) return;
      const text = (await this.cfg.transcribePcm16(merged, 16000)).trim();
      if (text) await this.handleUtterance(text);
    } else if (event.type === "speech.transcript") {
      this.audioChunks = [];
      await this.handleUtterance(event.text);
    } else if (event.type === "text.inject") {
      if (event.role === "system") {
        if (event.requestReply) await this.announceAssistantNote(event.text);
      } else if (event.requestReply) {
        await this.handleUtterance(event.text);
      } else {
        this.emit({ type: "transcript", role: "user", text: event.text, final: true });
      }
    } else if (event.type === "tool.result") {
      if (event.scheduling !== "silent") {
        const msg = typeof event.output === "string"
          ? event.output
          : (event.output as { summary?: string })?.summary ?? JSON.stringify(event.output);
        if (msg) await this.announceAssistantNote(msg);
      }
    } else if (event.type === "response.cancel") {
      this.emit({ type: "barge_in" });
      this.emit({ type: "call.state", state: "listening" });
    } else if (event.type === "session.close") {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.audioChunks = [];
    this.emit({ type: "call.state", state: "ended" });
  }
}

/* ------------------------------------------------------------------ */
/* DotVoiceHub — manages live calls, transcripts & async callbacks     */
/* ------------------------------------------------------------------ */

export interface DotVoiceHubDeps {
  storage: Storage;
  botStore: BotStore;
  botTeamService: BotTeamService;
  botConversation: (bot: BotProfile, cwd: string) => Session;
  defaultCwd: () => string;
  attachmentsDir?: string;
  logsDir?: string;
  sessionProvider: (session: Session) => LlmProvider;
  fastVoiceProvider?: (session: Session) => LlmProvider;
  resolveCloudKey: (kind: "gemini" | "openai") => { apiKey: string; label: string } | null;
  broadcast: (event: ChoruxEvent) => void;
  hasLocalStt: () => boolean;
  voicePackManager?: VoicePackManager;
  transcribePcm16?: (pcm16: Buffer, sampleRate: number) => Promise<string>;
  adapterFactory?: (provider: VoiceProviderId) => VoiceSessionAdapter;
  synthesizeTts?: (text: string) => Promise<{ pcm16Base64: string; sampleRate: 24000 } | null>;
  getComputerConfig?: () => ComputerUseConfig;
  createHarnessSession?: (opts: { title?: string; cwd?: string }) => Session;
  listHarnessSessions?: (query?: string, limit?: number) => Array<{ id: string; title: string; cwd: string; running: boolean }>;
  runHarnessTask?: (sessionId: string, instruction: string, title: string) => Promise<{ ok: boolean; queued?: boolean; steered?: boolean; message: string }>;
  stopHarnessRun?: (sessionId: string) => Promise<boolean>;
  checkHarnessStatus?: (sessionId: string) => Promise<string>;
  getPendingPrompt?: (sessionId?: string) => {
    sessionId: string;
    sessionTitle: string;
    kind: "approval" | "ask";
    requestId: string;
    summary: string;
    options?: string[];
  } | null;
  resolveApproval?: (sessionId: string, requestId: string, decision: "once" | "session" | "always" | "deny") => boolean;
  answerQuestion?: (sessionId: string, requestId: string, answers: string[]) => boolean;
  activeBackgroundSummary?: () => { runningWorks: number; waitingWorks: number; runningHarness: number; label?: string };
  createSkyDiveSession?: (deps: ConstructorParameters<typeof SkyDiveLiveSession>[0]) => SkyDiveLiveSession;
}

interface ActiveCallRecord {
  callId: string;
  callKey: string;
  scope: VoiceCallScope;
  botId: string;
  botName: string;
  sessionId: string;
  activeSessionId: string;
  provider: VoiceProviderId;
  model: string;
  voice?: string;
  startedAt: number;
  connectedAt?: number;
  adapter: VoiceSessionAdapter;
  skydive: SkyDiveLiveSession;
  topicGuard: VoiceTopicGuard;
  sendJson: (payload: VoiceServerEvent) => void;
  closeSocket: () => void;
  turns: number;
  userSpoke: boolean;
  muted: boolean;
  uiCallState: VoiceCallState;
  elapsedSec: number;
  level: number;
  pillAttention?: "" | "working" | "need_user" | "ready";
  pillStatus?: string;
  lastPillPushAt?: number;
  pendingReport?: { title: string; summary: string; at: number };
  unmuteDeliverTimer?: ReturnType<typeof setTimeout>;
  keepaliveTimer?: ReturnType<typeof setInterval>;
  unsubPill?: () => void;
  glideTrace: Array<Record<string, unknown>>;
  glideFindings: Array<{ goal: string; answer: string; notes: string[]; urls: string[]; at: number }>;
  launchedWorks: Array<{ workRef: string; title: string }>;
  greetingTimer?: ReturnType<typeof setTimeout>;
  hangupTimer?: ReturnType<typeof setTimeout>;
  pendingHangup?: { reason?: string; at: number };
  speechBuf?: string;
  speechBufAt?: number;
  lastUserActionText?: string;
  lastUserActionAt?: number;
  lastGlideActAt?: number;
  nudgedActionAt?: number;
  transcript: Array<{ role: "user" | "assistant"; text: string; at: number }>;
}

const PROACTIVE_RU_GREETINGS = [
  "Привет, что такое?",
  "Привет, что случилось?",
  "Слушаю, что нужно?",
  "Да, привет — рассказывай.",
];

const GEMINI_LIVE_VOICES = [
  { id: "Aoede", label: "Aoede", tone: "Тёплый" },
  { id: "Puck", label: "Puck", tone: "Живой" },
  { id: "Charon", label: "Charon", tone: "Глубокий" },
  { id: "Kore", label: "Kore", tone: "Чёткий" },
  { id: "Fenrir", label: "Fenrir", tone: "Уверенный" },
  { id: "Zephyr", label: "Zephyr", tone: "Лёгкий" },
];

const OPENAI_REALTIME_VOICES = [
  { id: "alloy", label: "Alloy" },
  { id: "ash", label: "Ash" },
  { id: "ballad", label: "Ballad" },
  { id: "coral", label: "Coral" },
  { id: "echo", label: "Echo" },
  { id: "sage", label: "Sage" },
  { id: "shimmer", label: "Shimmer" },
  { id: "verse", label: "Verse" },
];

export class DotVoiceHub {
  private readonly activeCalls = new Map<string, ActiveCallRecord>();
  private lastVoicePackStatus: VoicePackStatus | null = null;

  constructor(private readonly deps: DotVoiceHubDeps) {}

  getStatus(voicePack?: VoicePackStatus | null) {
    const vp = voicePack ?? this.lastVoicePackStatus;
    if (voicePack) this.lastVoicePackStatus = voicePack;
    const gemini = this.deps.resolveCloudKey("gemini");
    const openai = this.deps.resolveCloudKey("openai");
    const localStt = this.deps.hasLocalStt();
    const localTts = hasLocalMacTts();
    const localLiveReady = Boolean(vp?.ready);
    const localLiveInstalled = Boolean(vp?.installed);
    const providers = [
      {
        id: "gemini-live" as const,
        label: "Gemini Live",
        model: process.env.CHORUX_GEMINI_LIVE_MODEL || "gemini-live-1",
        available: Boolean(gemini),
        voices: GEMINI_LIVE_VOICES,
        hint: gemini ? `Подключён (${gemini.label}) · barge-in + async` : "Нужен ключ Gemini в Настройках",
      },
      {
        id: "openai-realtime" as const,
        label: "OpenAI Realtime",
        model: process.env.CHORUX_OPENAI_REALTIME_MODEL || "gpt-realtime-2.1",
        available: Boolean(openai),
        voices: OPENAI_REALTIME_VOICES,
        hint: openai ? `Подключён (${openai.label}) · low-latency` : "Нужен ключ OpenAI в Настройках",
      },
      {
        id: "local" as const,
        label: "Local",
        model: "local-cascade",
        available: true,
        hint: localStt
          ? (localTts ? "Локально · без API-лимитов звонка" : "Локальный STT + голос браузера")
          : "Через браузер / локальную LLM (без ключей)",
      },
      {
        id: "local-live" as const,
        label: "Local Live (MLX)",
        model: vp?.profile ? `qwen3-tts · ${vp.profile}` : "qwen3-tts-mlx",
        available: localLiveReady,
        optIn: true,
        hint: localLiveReady
          ? "Готов · Qwen3-TTS MLX · перебивание + реакции"
          : localLiveInstalled
            ? (vp?.state === "warming" ? "Прогревается на Apple Silicon…" : "Установлен · нажми для запуска")
            : "Отдельный пакет · нажми, чтобы установить",
      },
    ];
    // Keep Cloud APIs as default; Local Live is strictly explicit opt-in.
    const defaultProvider: VoiceProviderId = gemini ? "gemini-live" : openai ? "openai-realtime" : "local";
    const active = [...this.activeCalls.values()][0];
    return {
      providers,
      defaultProvider,
      localSttAvailable: localStt,
      localTtsAvailable: localTts,
      voicePack: vp ?? null,
      activeCall: active
        ? { callId: active.callId, botId: active.botId, provider: active.provider, model: active.model, startedAt: active.startedAt }
        : null,
    };
  }

  async getStatusAsync() {
    const vp = this.deps.voicePackManager ? await this.deps.voicePackManager.getStatus() : null;
    return this.getStatus(vp);
  }

  private pickProvider(requested?: string): VoiceProviderId {
    if (requested === "local-live") return "local-live";
    if (requested === "gemini-live" && this.deps.resolveCloudKey("gemini")) return "gemini-live";
    if (requested === "openai-realtime" && this.deps.resolveCloudKey("openai")) return "openai-realtime";
    if (requested === "local") return "local";
    if (this.deps.resolveCloudKey("gemini")) return "gemini-live";
    if (this.deps.resolveCloudKey("openai")) return "openai-realtime";
    return "local";
  }

  private createAdapter(provider: VoiceProviderId): VoiceSessionAdapter {
    if (this.deps.adapterFactory) return this.deps.adapterFactory(provider);
    if (provider === "gemini-live") return new GeminiLiveAdapter();
    if (provider === "openai-realtime") return new OpenAiRealtimeAdapter();
    if (provider === "local-live") {
      const url = this.deps.voicePackManager?.url ?? "http://127.0.0.1:4328";
      const client = new VoicePackClient(url, () => this.deps.voicePackManager?.getAuthToken() ?? null);
      return new LocalLiveAdapter({ client });
    }
    return new LocalCascadeAdapter();
  }

  private appendCallMessage(sessionId: string, role: "user" | "assistant", text: string, meta: Record<string, unknown>): void {
    const clean = text.trim();
    if (!clean) return;
    const msg: ChatMessage = {
      id: id("msg"),
      sessionId,
      role,
      createdAt: now(),
      parts: [{ type: "text", text: clean }],
      meta,
    };
    this.deps.storage.appendMessage(msg);
    this.deps.broadcast({ type: "message.start", sessionId, message: msg });
    this.deps.broadcast({ type: "message.end", sessionId, message: msg });
  }

  private buildRecentCallContext(sessionId: string): string {
    const sections: string[] = [];
    const roster = this.deps.botStore.listBots().filter((b) => !b.isDot);
    if (roster.length > 0) {
      sections.push(`Team bots: ${roster.map((b) => `${b.name} (${b.role})`).join(", ")}.`);
    }
    try {
      const works = this.deps.botTeamService.coord.listWorks({ limit: 10 });
      if (works.length > 0) {
        const lines = works.map((w) => {
          const statusTag = w.status === "running" || w.status === "queued"
            ? "RUNNING NOW"
            : w.status === "waiting"
              ? "WAITING FOR INPUT"
              : w.status === "done"
                ? "DONE"
                : w.status === "stopped"
                  ? `STOPPED — NOT RUNNING${w.error ? `: ${w.error.replace(/\s+/g, " ").slice(0, 120)}` : ""}`
                  : `FAILED — NOT RUNNING${w.error ? `: ${w.error.replace(/\s+/g, " ").slice(0, 120)}` : ""}`;
          const tail = w.status === "waiting" && w.question
            ? `waiting: ${w.question.slice(0, 120)}`
            : w.resultSummary
              ? w.resultSummary.replace(/\s+/g, " ").slice(0, 160)
              : w.goal.replace(/\s+/g, " ").slice(0, 120);
          return `- #${w.workRef} [${statusTag}] ${tail}`;
        });
        sections.push(["Recent background works:", ...lines].join("\n"));
      }
    } catch { /* ignore */ }
    try {
      const recent = this.deps.storage.listRecentMessages(sessionId, 18, { includeHidden: false });
      const lines: string[] = [];
      let totalChars = 0;
      for (const m of recent) {
        const kind = typeof m.meta?.kind === "string" ? m.meta.kind : "";
        if (kind === "dot_voice" || kind === "dot_call_summary") continue;
        const text = m.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { text: string }).text)
          .join("\n")
          .replace(/\s+/g, " ")
          .trim();
        if (!text || /^\*\*Provider error\*\*/i.test(text)) continue;
        const speaker = m.role === "user" ? "User" : "You (earlier in chat)";
        const snippet = text.slice(0, 650);
        if (totalChars + snippet.length > 3400) break;
        lines.push(`${speaker}: ${snippet}`);
        totalChars += snippet.length;
      }
      if (lines.length > 0) {
        sections.push([
          "Recent chat context (you ALREADY sent/received these messages before the call — refer to them naturally when asked for reports, status, or follow-ups):",
          ...lines,
        ].join("\n"));
      }
    } catch { /* ignore */ }
    const domCtx = this.extractKnownDomainsContext(sessionId);
    if (domCtx) sections.push(domCtx);
    return sections.join("\n\n").slice(0, 4500);
  }

  private appendGlideTrace(record: ActiveCallRecord, entry: Record<string, unknown>): void {
    const row = { callId: record.callId, sessionId: record.sessionId, ...entry };
    record.glideTrace.push(row);
    if (record.glideTrace.length > 80) record.glideTrace.shift();
    if (!this.deps.logsDir) return;
    try {
      mkdirSync(this.deps.logsDir, { recursive: true });
      appendFileSync(join(this.deps.logsDir, "glide.ndjson"), JSON.stringify(row) + "\n");
    } catch { /* best effort */ }
  }

  private syncCallPill(record: ActiveCallRecord, force = false): void {
    const t = now();
    if (!force && record.lastPillPushAt && t - record.lastPillPushAt < 180) return;
    record.lastPillPushAt = t;
    const sd = record.skydive.getState();
    let statusText = record.pillStatus
      ?? (sd.enabled && sd.status === "acting" && sd.lastAction ? sd.lastAction : "")
      ?? "";
    let attention: "" | "working" | "need_user" | "ready" = record.pillAttention
      ?? (sd.enabled && sd.status === "acting" ? "working" : "");
    if (!statusText && !attention && this.deps.activeBackgroundSummary) {
      const bg = this.deps.activeBackgroundSummary();
      if (bg.waitingWorks > 0) {
        attention = "need_user";
        statusText = `Ждёт ответа · ${bg.waitingWorks}`;
      } else if (bg.runningWorks > 0 || bg.runningHarness > 0) {
        attention = "working";
        statusText = bg.label
          || (bg.runningWorks > 0 ? `В фоне · ${bg.runningWorks}` : "Chorux работает");
      }
    }
    void record.skydive.updateCallPill({
      active: this.activeCalls.get(record.callKey)?.callId === record.callId,
      alwaysShow: false,
      callState: record.uiCallState,
      muted: record.muted,
      glideEnabled: sd.enabled,
      statusText,
      attention,
      level: record.level,
      elapsedSec: record.elapsedSec,
      botName: record.botName,
    }).catch(() => undefined);
  }

  private extractKnownDomainsContext(sessionId: string): string {
    const domains = new Set<string>();
    const urlRe = /\b((?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ai|site|com|ru|io|dev|app|net|org|co|so|gg|tv|me))\b/gi;
    const collectFromText = (text: string) => {
      if (domains.size >= 18) return;
      for (const match of text.matchAll(urlRe)) {
        const d = match[1].replace(/^https?:\/\/(?:www\.)?/i, "").toLowerCase();
        if (d && !d.endsWith(".ts") && !d.endsWith(".js") && !d.endsWith(".md") && !d.endsWith(".json") && !/localhost|127\.0\.0\.1|example\.com/.test(d)) {
          domains.add(d);
          if (domains.size >= 18) break;
        }
      }
    };
    const session = this.deps.storage.getSession(sessionId);
    if (session?.title) collectFromText(session.title);
    if (session?.cwd) {
      const base = basename(session.cwd).trim();
      if (base && /^[a-z0-9._-]+$/i.test(base)) domains.add(base);
      try {
        const pkgPath = join(session.cwd, "package.json");
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string; homepage?: string };
          if (pkg.homepage) collectFromText(pkg.homepage);
          if (pkg.name && !pkg.name.startsWith("@")) domains.add(pkg.name);
        }
      } catch { /* ignore */ }
      for (const rel of ["README.md", "DESIGN.md", ".git/config"]) {
        try {
          const p = join(session.cwd, rel);
          if (existsSync(p)) {
            collectFromText(readFileSync(p, "utf8").slice(0, 8192));
          }
        } catch { /* ignore */ }
      }
    }
    try {
      const recent = this.deps.storage.listRecentMessages(sessionId, 60, { includeHidden: false });
      for (const m of recent) {
        const text = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ");
        collectFromText(text);
        if (domains.size >= 18) break;
      }
    } catch { /* ignore */ }
    if (domains.size === 0) return "";
    return `Known workspace domains & project names (prefer these over garbled Russian ASR): ${[...domains].join(", ")}.`;
  }

  private deliverCompletionToCall(
    record: ActiveCallRecord,
    payload: { toolName: string; callId: string; title: string; summary: string; postToChat?: boolean; needUser?: boolean },
  ): void {
    if (payload.postToChat) {
      this.appendCallMessage(record.sessionId, "assistant", `**${payload.title}**\n\n${payload.summary}`, {
        kind: "dot_voice_note",
        callId: record.callId,
        fromVoice: true,
      });
    }
    if (payload.needUser) {
      record.pillAttention = "need_user";
      record.pillStatus = payload.summary.slice(0, 32);
      this.syncCallPill(record, true);
      this.deps.broadcast({
        type: "desktop.notify",
        sessionId: record.sessionId,
        title: "Chorux Glide · нужна твоя помощь",
        message: payload.summary.slice(0, 140),
      });
      void record.adapter.send({
        type: "text.inject",
        role: "system",
        requestReply: true,
        text: `[Glide HIT A BLOCKER and needs the user: «${payload.summary}». Briefly call out to the user aloud right now in casual Russian (e.g. 'Эй, подойди на секунду — нужно пройти капчу / войти в аккаунт').]`,
      }).catch(() => undefined);
      return;
    }

    if (record.muted) {
      record.pendingReport = { title: payload.title, summary: payload.summary, at: now() };
      record.pillAttention = "ready";
      record.pillStatus = "Готово · включи микрофон";
      this.syncCallPill(record, true);
      this.deps.broadcast({
        type: "desktop.notify",
        sessionId: record.sessionId,
        title: `Chorux · готово: ${payload.title.slice(0, 42)}`,
        message: payload.summary.slice(0, 140),
      });
      // Inject full report silently into context, then trigger a brief callout without dumping details yet.
      void record.adapter.send({
        type: "tool.result",
        callId: payload.callId,
        name: payload.toolName,
        output: { summary: payload.summary },
        scheduling: "silent",
      }).catch(() => undefined);
      void record.adapter.send({
        type: "text.inject",
        role: "system",
        requestReply: true,
        text: `[Mission complete while user's microphone is MUTED. Do NOT read the full report yet! Just briefly call out aloud in 1 short casual Russian sentence: 'Всё, я закончил — слышишь меня? Как подойдёшь, включай микрофон, расскажу что нашёл.']`,
      }).catch(() => undefined);
      return;
    }

    record.pillAttention = "";
    record.pillStatus = "";
    this.syncCallPill(record, true);
    void record.adapter.send({
      type: "tool.result",
      callId: payload.callId,
      name: payload.toolName,
      output: { summary: payload.summary },
      scheduling: "when_idle",
    }).catch(() => undefined);
  }

  private async summarizeTranscript(
    sessionId: string,
    transcript: Array<{ role: "user" | "assistant"; text: string; at: number }>,
  ): Promise<string> {
    if (transcript.length === 0) return "";
    const isRussian = transcript.some((t) => t.role === "user" && /[а-яА-ЯёЁ]{3,}/.test(t.text));
    const fallback = (() => {
      const userLines = transcript.filter((t) => t.role === "user").map((t) => t.text.trim()).filter(Boolean);
      const lastAssistant = [...transcript].reverse().find((t) => t.role === "assistant")?.text.trim();
      const parts: string[] = [];
      if (userLines.length > 0) {
        parts.push(`Обсудили: ${userLines.slice(0, 3).map((s) => s.slice(0, 90)).join("; ")}.`);
      }
      if (lastAssistant) {
        parts.push(`Итог: ${lastAssistant.slice(0, 140)}${lastAssistant.length > 140 ? "…" : ""}`);
      }
      return parts.join(" ").trim();
    })();
    try {
      const session = this.deps.storage.getSession(sessionId);
      if (!session) return fallback;
      const llm = this.deps.fastVoiceProvider
        ? this.deps.fastVoiceProvider(session)
        : this.deps.sessionProvider(session);
      if (llm.id === "mock") return fallback;
      const dialogue = transcript
        .slice(-24)
        .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text.slice(0, 300)}`)
        .join("\n");
      const langRule = isRussian
        ? "Write STRICTLY in Russian (Cyrillic), even if the dialogue contains English site names, brands, or a short 'alo' greeting."
        : "Write in the same language as the user's messages.";
      const raw = await completeText(
        llm,
        [{ role: "user", content: [{ type: "text", text: dialogue }] }],
        {
          effort: "standard",
          maxTokens: 160,
          signal: AbortSignal.timeout(5_000),
          systemStatic: `Write a super concise 1–2 sentence summary of this voice call (what the user asked and what was done or decided). ${langRule} No markdown, no headers.`,
        },
      );
      const clean = raw.replace(/\s+/g, " ").trim();
      return clean || fallback;
    } catch {
      return fallback;
    }
  }

  private resolveCallRecord(keyOrId?: string): ActiveCallRecord | undefined {
    if (!keyOrId) return [...this.activeCalls.values()][0];
    return this.activeCalls.get(keyOrId)
      ?? this.activeCalls.get(`bot:${keyOrId}`)
      ?? this.activeCalls.get(`session:${keyOrId}`);
  }

  private buildHarnessCallContext(session: Session): string {
    const sections: string[] = [`Session: "${session.title}" · Workspace: ${session.cwd}`];
    try {
      const recent = this.deps.storage.listRecentMessages(session.id, 18, { includeHidden: false });
      const lines: string[] = [];
      let totalChars = 0;
      for (const m of recent) {
        const kind = typeof m.meta?.kind === "string" ? m.meta.kind : "";
        if (kind === "dot_voice" || kind === "dot_call_summary") continue;
        const text = m.parts
          .filter((p) => p.type === "text")
          .map((p) => (p as { text: string }).text)
          .join("\n")
          .replace(/\s+/g, " ")
          .trim();
        if (!text || /^\*\*Provider error\*\*/i.test(text)) continue;
        const speaker = m.role === "user" ? "User" : "Chorux";
        const snippet = text.slice(0, 650);
        if (totalChars + snippet.length > 3400) break;
        lines.push(`${speaker}: ${snippet}`);
        totalChars += snippet.length;
      }
      if (lines.length > 0) {
        sections.push(["Recent session context:", ...lines].join("\n"));
      }
    } catch { /* ignore */ }
    const domCtx = this.extractKnownDomainsContext(session.id);
    if (domCtx) sections.push(domCtx);
    return sections.join("\n\n").slice(0, 4500);
  }

  async openCall(
    opts: {
      scope?: VoiceCallScope;
      botId?: string;
      sessionId?: string;
      requestedProvider?: string;
      voice?: string;
      greetFirst?: boolean;
      skydive?: boolean;
    },
    socket: { sendJson: (event: VoiceServerEvent) => void; close: () => void },
  ): Promise<ActiveCallRecord | null> {
    const scope: VoiceCallScope = opts.scope === "harness" ? "harness" : "dot";
    let bot: BotProfile | undefined;
    let session: Session;
    let displayName: string;
    let callKey: string;
    let botIdField: string;

    if (scope === "harness") {
      const targetSession = opts.sessionId
        ? this.deps.storage.getSession(opts.sessionId)
        : undefined;
      if (!targetSession) {
        socket.sendJson({ type: "error", message: "Сессия Chorux не найдена." });
        socket.sendJson({ type: "call.state", state: "error", detail: "Session not found" });
        return null;
      }
      session = targetSession;
      displayName = targetSession.title?.trim() || "Chorux";
      callKey = `session:${session.id}`;
      botIdField = callKey;
    } else {
      const bots = this.deps.botStore.listBots();
      bot = (opts.botId ? bots.find((b) => b.id === opts.botId) : undefined)
        ?? bots.find((b) => b.isDot)
        ?? this.deps.botTeamService.ensureDot();
      const workspace = bot.cwd && existsSync(bot.cwd) ? bot.cwd : this.deps.defaultCwd();
      session = this.deps.botConversation(bot, workspace);
      displayName = bot.name;
      callKey = `bot:${bot.id}`;
      botIdField = bot.id;
    }

    // End any previous active call for this target cleanly.
    const existing = this.activeCalls.get(callKey);
    if (existing) await this.endCall(callKey);

    const provider = this.pickProvider(opts.requestedProvider);
    const adapter = this.createAdapter(provider);
    const topicGuard = new VoiceTopicGuard();
    const callId = id("vcall");

    const skydiveDeps: ConstructorParameters<typeof SkyDiveLiveSession>[0] = {
      getConfig: () => this.deps.getComputerConfig?.() ?? DEFAULT_COMPUTER_USE_CONFIG,
      onFrame: (frame) => {
        void adapter.send({
          type: "video.frame",
          jpegBase64: frame.jpegBase64,
          widthPt: frame.widthPt,
          heightPt: frame.heightPt,
        }).catch(() => undefined);
      },
      onState: (state) => {
        socket.sendJson({ type: "skydive.state", state });
        this.syncCallPill(record, true);
      },
      onTrace: (entry) => {
        this.appendGlideTrace(record, entry);
      },
      resolveVisionPlanner: () => {
        const gKey = this.deps.resolveCloudKey("gemini")?.apiKey;
        if (gKey) return createGeminiVisionPlanner({ apiKey: gKey, preferredModel: process.env.CHORUX_GLIDE_VISION_MODEL || "gemini-4-hydrogen" });
        const oKey = this.deps.resolveCloudKey("openai")?.apiKey;
        if (oKey) return createOpenAiVisionPlanner({ apiKey: oKey });
        return createAxHeuristicPlanner();
      },
      onGoalSettled: (result) => {
        const isOk = result.status === "done";
        const isNeedUser = result.status === "need_user";
        const tag = isOk
          ? "Glide ГОТОВО"
          : isNeedUser
            ? "Glide НУЖНА ПОМОЩЬ"
            : result.status === "privacy_excluded"
              ? "Glide ПАУЗА"
              : "Glide НЕ ВЫШЛО";
        const summary = result.answer.slice(0, 500);
        if (isOk || (result.notes && result.notes.length > 0)) {
          const urls = [...new Set(result.steps.map((s) => s.url).filter((u): u is string => Boolean(u)))].slice(0, 8);
          record.glideFindings.push({
            goal: result.goal,
            answer: result.answer.slice(0, 420),
            notes: (result.notes ?? []).slice(-12),
            urls,
            at: now(),
          });
          if (record.glideFindings.length > 4) record.glideFindings.shift();
        }
        socket.sendJson({
          type: "tool.event",
          name: "GlideRunGoal",
          status: isOk ? "done" : "error",
          summary: isOk ? "Готово" : isNeedUser ? "Жду тебя" : summary.slice(0, 36),
        });
        this.deliverCompletionToCall(record, {
          toolName: "GlideRunGoal",
          callId: `glide:${now()}`,
          title: result.goal.slice(0, 64),
          summary: `[${tag}] ${summary}`,
          postToChat: isOk && (result.steps.length >= 4 || record.muted),
          needUser: isNeedUser,
        });
      },
    };
    const skydive = this.deps.createSkyDiveSession
      ? this.deps.createSkyDiveSession(skydiveDeps)
      : new SkyDiveLiveSession(skydiveDeps);

    const record: ActiveCallRecord = {
      callId,
      callKey,
      scope,
      botId: botIdField,
      botName: displayName,
      sessionId: session.id,
      activeSessionId: session.id,
      provider,
      model: adapter.model,
      voice: opts.voice,
      startedAt: now(),
      adapter,
      skydive,
      topicGuard,
      sendJson: socket.sendJson,
      closeSocket: socket.close,
      turns: 0,
      userSpoke: false,
      muted: false,
      uiCallState: "connecting",
      elapsedSec: 0,
      level: 0,
      glideTrace: [],
      glideFindings: [],
      launchedWorks: [],
      transcript: [],
    };
    this.activeCalls.set(callKey, record);

    record.unsubPill = record.skydive.onPillAction((action) => {
      if (action === "stopGlide") {
        void record.skydive.emergencyStop("pill_stop");
        socket.sendJson({ type: "call.remote_action", action: "stopGlide" });
      } else if (action === "toggleMute" || action === "toggleGlide" || action === "hangup") {
        socket.sendJson({ type: "call.remote_action", action });
      }
    });

    // 10s heartbeat feeds the Notch Island 35s stale watchdog + silent PCM16 keepalive while muted.
    const SILENT_KEEPALIVE_PCM = Buffer.alloc(3200).toString("base64");
    record.keepaliveTimer = setInterval(() => {
      if (this.activeCalls.get(callKey)?.callId !== callId) return;
      this.syncCallPill(record, true);
      if (record.provider === "gemini-live" && record.muted) {
        void record.adapter.send({
          type: "audio.append",
          pcm16Base64: SILENT_KEEPALIVE_PCM,
          sampleRate: 16000,
        }).catch(() => undefined);
      }
    }, 10_000);

    const buildGlideHandoffBlock = (): string => {
      const fresh = record.glideFindings.filter((f) => now() - f.at < 15 * 60_000);
      if (fresh.length === 0) return "";
      const chunks = fresh.map((f) => {
        const parts = [`- Цель: ${f.goal}`, `  Итог: ${f.answer}`];
        if (f.notes.length > 0) parts.push(`  Факты: ${f.notes.slice(-6).join(" | ")}`);
        if (f.urls.length > 0) parts.push(`  URL: ${f.urls.join(", ")}`);
        return parts.join("\n");
      });
      return `\n\n[Факты и URL из просмотра экрана Glide в этом звонке:\n${chunks.join("\n")}\n]`;
    };

    const resolveDotContext = () => {
      const targetBot = bot ?? this.deps.botStore.listBots().find((b) => b.isDot) ?? this.deps.botTeamService.ensureDot();
      const ws = targetBot.cwd && existsSync(targetBot.cwd) ? targetBot.cwd : this.deps.defaultCwd();
      const dotSession = this.deps.botConversation(targetBot, ws);
      return { dotBot: targetBot, dotSession, dotRuntime: this.deps.botTeamService.toolRuntimeForSession(dotSession) };
    };
    const runtime = scope === "dot" ? this.deps.botTeamService.toolRuntimeForSession(session) : resolveDotContext().dotRuntime;
    let assistantBuffer = "";
    adapter.onEvent((event) => {
      socket.sendJson(event);
      if (event.type === "barge_in") {
        record.userSpoke = true;
        if (record.unmuteDeliverTimer) {
          clearTimeout(record.unmuteDeliverTimer);
          record.unmuteDeliverTimer = undefined;
        }
      } else if (event.type === "call.state") {
        record.uiCallState = event.state;
        this.syncCallPill(record, event.state === "speaking" || event.state === "error" || event.state === "ended");
      } else if (event.type === "transcript") {
        if (event.role === "user" && event.final) {
          record.turns += 1;
          record.userSpoke = true;
          if (record.unmuteDeliverTimer) {
            clearTimeout(record.unmuteDeliverTimer);
            record.unmuteDeliverTimer = undefined;
          }
          const clean = event.text.trim();
          if (clean) {
            record.transcript.push({ role: "user", text: clean, at: now() });
            // Streaming utterance buffer catches fragmented Gemini Live inputTranscription chunks immediately.
            const tNow = now();
            const isFresh = !record.speechBufAt || tNow - record.speechBufAt > 1_600;
            record.speechBuf = isFresh ? clean : `${record.speechBuf ?? ""} ${clean}`.replace(/\s+/g, " ").trim();
            record.speechBufAt = tNow;

            if (record.skydive.isEnabled) {
              const buffered = record.speechBuf;
              if (looksLikeScreenActionRequest(buffered) || looksLikeScreenActionRequest(clean)) {
                record.lastUserActionText = buffered.slice(-200);
                record.lastUserActionAt = tNow;
              }
              void record.skydive.tryInstantUtterance(buffered).then((res) => {
                if (res.matched && res.executed) {
                  record.lastGlideActAt = now();
                  record.speechBuf = "";
                  record.speechBufAt = 0;
                  socket.sendJson({
                    type: "tool.event",
                    name: res.stopped ? "GlideStop" : "GlideInstant",
                    status: "done",
                    summary: res.label ?? res.command,
                  });
                  const note = res.stopped
                    ? "[Instant reflex executed: Glide STOPPED by user voice command. Do not execute further screen actions.]"
                    : `[Instant reflex already executed locally (${res.label ?? res.command}). Do NOT repeat this action — just confirm in 1–2 short words.]`;
                  void record.adapter.send({
                    type: "text.inject",
                    role: "system",
                    requestReply: false,
                    text: note,
                  }).catch(() => undefined);
                }
              }).catch(() => undefined);
            }
          }
        } else if (event.role === "assistant") {
          record.speechBuf = "";
          record.speechBufAt = 0;
          if (event.final) {
            const full = event.text.trim() || assistantBuffer.trim();
            assistantBuffer = "";
            if (full) record.transcript.push({ role: "assistant", text: full, at: now() });
          } else {
            assistantBuffer += event.text;
          }
        }
      } else if (event.type === "audio.done") {
        if (assistantBuffer.trim()) {
          const flushed = assistantBuffer.trim();
          assistantBuffer = "";
          record.transcript.push({ role: "assistant", text: flushed, at: now() });
        }
        // Anti-stall watchdog: if the model talked without calling GlideAct after an explicit screen request, nudge ONCE immediately.
        const actionAt = record.lastUserActionAt ?? 0;
        const actedAt = record.lastGlideActAt ?? 0;
        if (
          record.skydive.isEnabled
          && !record.pendingHangup
          && actionAt > actedAt
          && record.nudgedActionAt !== actionAt
          && now() - actionAt < 8_000
          && record.lastUserActionText
        ) {
          record.nudgedActionAt = actionAt;
          void record.adapter.send({
            type: "text.inject",
            role: "system",
            requestReply: true,
            text: `[URGENT: User asked «${record.lastUserActionText}» and you replied WITHOUT acting on screen. Call GlideRunGoal (for UI/email/clicks) or GlideAct (for open/scroll/press) NOW!]`,
          }).catch(() => undefined);
        }
        if (record.pendingHangup) {
          if (record.hangupTimer) clearTimeout(record.hangupTimer);
          record.hangupTimer = setTimeout(() => {
            void this.endCall(callKey, callId);
          }, 2_600);
        }
      }
    });

    const executeTool = async (name: string, args: Record<string, unknown>) => {
      if (name === "EndCall") {
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : "user_goodbye";
        record.pendingHangup = { reason, at: now() };
        socket.sendJson({ type: "call.ending", reason });
        if (record.hangupTimer) clearTimeout(record.hangupTimer);
        record.hangupTimer = setTimeout(() => {
          void this.endCall(callKey, callId);
        }, 7_000);
        return { output: "Call will close automatically after your brief farewell finishes playing." };
      }

      if (name === "ResolveApproval") {
        const rawDecision = String(args.decision ?? "deny");
        const decision = (rawDecision === "once" || rawDecision === "session" || rawDecision === "always" || rawDecision === "deny")
          ? rawDecision
          : "deny";
        const targetSid = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : record.activeSessionId;
        const pending = this.deps.getPendingPrompt?.(targetSid) ?? this.deps.getPendingPrompt?.();
        if (!pending || pending.kind !== "approval") {
          return { output: "No pending approval request right now." };
        }
        const ok = this.deps.resolveApproval?.(pending.sessionId, pending.requestId, decision) ?? false;
        if (ok) {
          record.pillAttention = "";
          record.pillStatus = "";
          this.syncCallPill(record, true);
        }
        return {
          output: ok
            ? `Approval "${pending.summary.slice(0, 80)}" marked as ${decision}.`
            : "Could not resolve the approval request (it may have already expired).",
          isError: !ok,
        };
      }

      if (name === "AnswerAgentQuestion") {
        const rawAnswers = Array.isArray(args.answers)
          ? args.answers.map((v) => String(v ?? "").trim()).filter(Boolean)
          : typeof args.answers === "string" && args.answers.trim()
            ? [args.answers.trim()]
            : [];
        if (!rawAnswers.length) return { output: "At least one answer string is required.", isError: true };
        const targetSid = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : record.activeSessionId;
        const pending = this.deps.getPendingPrompt?.(targetSid) ?? this.deps.getPendingPrompt?.();
        if (!pending || pending.kind !== "ask") {
          return { output: "No pending question right now." };
        }
        const ok = this.deps.answerQuestion?.(pending.sessionId, pending.requestId, rawAnswers) ?? false;
        if (ok) {
          record.pillAttention = "";
          record.pillStatus = "";
          this.syncCallPill(record, true);
        }
        return {
          output: ok
            ? `Sent answer to "${pending.summary.slice(0, 80)}".`
            : "Could not send answer (the question may have already expired).",
          isError: !ok,
        };
      }

      // Shared Glide live GUI tools (with SkyDive* backwards-compat aliases).
      if (name === "GlideRunGoal") {
        const goal = String(args.goal ?? "").trim();
        if (!goal) return { output: "Goal is required.", isError: true };
        const targetText = typeof args.targetText === "string" && args.targetText.trim() ? args.targetText.trim() : undefined;
        const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
        const mode = args.mode === "mission" || args.mode === "quick" ? args.mode : undefined;
        record.lastGlideActAt = now();
        record.pillAttention = "working";
        record.pillStatus = goal.slice(0, 28);
        this.syncCallPill(record, true);
        const started = record.skydive.startGoal({ goal, targetText, app, mode });
        if (!started.started) {
          record.pillAttention = "";
          record.pillStatus = "";
          this.syncCallPill(record, true);
          return { output: started.error ?? "Could not start Glide goal.", isError: true };
        }
        return {
          output: `Glide autonomous loop started for "${goal}"${mode === "mission" ? " (mission mode)" : ""}. Confirm briefly in 2-4 words and wait for the verified [Glide ГОТОВО] or [Glide НУЖНА ПОМОЩЬ] update.`,
          queued: true,
        };
      }
      if (name === "GlideSendScreenshot") {
        const shot = await record.skydive.captureScreenshot();
        if (!shot) {
          return { output: "Could not capture screenshot (screen permission or excluded privacy window).", isError: true };
        }
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "";
        const caption = typeof args.caption === "string" && args.caption.trim()
          ? args.caption.trim()
          : (shot.frontmostApp ? `Скриншот экрана · ${shot.frontmostApp}` : "Скриншот экрана");
        const baseDir = this.deps.attachmentsDir ?? join(tmpdir(), "chorux-glide-shots");
        const targetDir = join(baseDir, session.id);
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        const fileName = `glide-${now()}.jpg`;
        const fullPath = join(targetDir, fileName);
        writeFileSync(fullPath, shot.buf, { mode: 0o600 });
        const displayText = title ? `**${title}**\n\n${caption}` : caption;
        const msg: ChatMessage = {
          id: id("msg"),
          sessionId: session.id,
          role: "assistant",
          createdAt: now(),
          parts: [
            { type: "text", text: displayText },
            {
              type: "attachment",
              attachment: {
                id: id("att"),
                kind: "image",
                name: fileName,
                path: fullPath,
                size: shot.buf.length,
                meta: { mediaType: "image/jpeg", fromVoice: true, url: shot.frontmostUrl },
              },
            },
          ],
          meta: { kind: "dot_voice_note", callId, fromVoice: true },
        };
        this.deps.storage.appendMessage(msg);
        this.deps.broadcast({ type: "message.start", sessionId: session.id, message: msg });
        this.deps.broadcast({ type: "message.end", sessionId: session.id, message: msg });
        if (scope === "dot" && bot) {
          void this.deps.botTeamService.deliverToDotTelegram(bot.id, displayText).catch(() => undefined);
        }
        return { output: `Real screenshot captured and posted to chat (${fileName}, ${Math.round(shot.buf.length / 1024)} KB).` };
      }
      if (name === "GlideAct" || name === "SkyDiveAct") {
        const commands = Array.isArray(args.commands)
          ? args.commands.map((c) => String(c ?? "")).filter(Boolean)
          : [];
        const coordSpace: SkyDiveCoordSpace = args.coordSpace === "points" ? "points" : "norm1000";
        const mode = args.mode === "drive" || args.mode === "background" || args.mode === "guide"
          ? args.mode
          : undefined;
        const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
        const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined;
        record.lastGlideActAt = now();
        // Guardrail: never allow Gemini Live to fire blind raw click/double coordinates from 2-FPS previews!
        const hasRawCoordClick = commands.some((c) => /^(?:click|double|dblclick)\s+-?\d+/i.test(c.trim()));
        if (hasRawCoordClick) {
          const redirectedGoal = label || record.lastUserActionText || "Нажми нужный элемент на экране";
          const started = record.skydive.startGoal({ goal: redirectedGoal, app });
          if (started.started) {
            this.appendGlideTrace(record, { ts: now(), kind: "redirect_click_to_goal", raw: commands, goal: redirectedGoal });
            return {
              output: `Raw coordinate click redirected to verified GlideRunGoal("${redirectedGoal}"). Wait for [Glide ГОТОВО] before claiming success.`,
              queued: true,
            };
          }
        }
        const res = await record.skydive.runCommandBatch({ commands, coordSpace, app, label, mode });
        return {
          output: JSON.stringify(res),
          isError: !res.ok && res.executed.length === 0,
        };
      }
      if (name === "GlideInspect" || name === "SkyDiveInspect") {
        const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        const res = await record.skydive.inspectScreen({ app, limit });
        return { output: JSON.stringify(res), isError: !res.ok };
      }
      if (name === "GlideAnnotate" || name === "SkyDiveAnnotate") {
        const action = (args.action === "point" || args.action === "circle" || args.action === "arrow"
          || args.action === "highlight" || args.action === "status" || args.action === "clear" || args.action === "hide")
          ? args.action
          : "point";
        const res = await record.skydive.annotate({
          action,
          x: typeof args.x === "number" ? args.x : undefined,
          y: typeof args.y === "number" ? args.y : undefined,
          width: typeof args.width === "number" ? args.width : undefined,
          height: typeof args.height === "number" ? args.height : undefined,
          x2: typeof args.x2 === "number" ? args.x2 : undefined,
          y2: typeof args.y2 === "number" ? args.y2 : undefined,
          text: typeof args.text === "string" ? args.text : undefined,
          coordSpace: args.coordSpace === "points" ? "points" : "norm1000",
        });
        return { output: res.ok ? "Overlay updated." : (res.error ?? "Overlay failed."), isError: !res.ok };
      }
      if (name === "GlideStop" || name === "SkyDiveStop") {
        await record.skydive.emergencyStop(typeof args.reason === "string" ? args.reason : "model_stop");
        return { output: "Glide stopped and overlays cleared." };
      }

      if (name === "SendChatMessage") {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const body = typeof args.text === "string" ? args.text.trim() : "";
        const cleanText = title ? `**${title}**\n\n${body}` : body;
        if (!cleanText) return { output: "Message text is required.", isError: true };
        this.appendCallMessage(session.id, "assistant", cleanText, {
          kind: "dot_voice_note",
          callId,
          fromVoice: true,
        });
        if (scope === "dot" && bot) {
          void this.deps.botTeamService.deliverToDotTelegram(bot.id, cleanText).catch(() => undefined);
        }
        return { output: "Posted to chat." };
      }

      // Unified native Chorux Harness tools (available in BOTH Dot and Harness calls!)
      if (name === "ListChoruxSessions") {
        const q = typeof args.query === "string" ? args.query : undefined;
        const limit = typeof args.limit === "number" ? args.limit : 12;
        const items = this.deps.listHarnessSessions
          ? this.deps.listHarnessSessions(q, limit)
          : this.deps.storage.listSessions(50, { visible: true })
            .filter((s) => !s.meta?.botId)
            .slice(0, limit)
            .map((s) => ({ id: s.id, title: s.title, cwd: s.cwd, running: false }));
        return { output: JSON.stringify({ sessions: items }) };
      }
      if (name === "ReadSessionContext") {
        const limit = Math.min(12, Math.max(2, Number(args.limit) || 6));
        let targetSessionId = record.activeSessionId;
        let label = "Current session";
        let targetBotId: string | undefined;
        if (typeof args.botName === "string" && args.botName.trim()) {
          const needle = args.botName.trim().toLowerCase();
          const hit = this.deps.botStore.listBots().find((b) => b.name.toLowerCase().includes(needle));
          if (!hit) return { output: `Bot "${args.botName}" not found.`, isError: true };
          targetBotId = hit.id;
          label = `Bot "${hit.name}" (${hit.role})`;
          if (hit.sessionId) targetSessionId = hit.sessionId;
          else {
            const ws = hit.cwd && existsSync(hit.cwd) ? hit.cwd : this.deps.defaultCwd();
            targetSessionId = this.deps.botConversation(hit, ws).id;
          }
        } else if (typeof args.sessionId === "string" && args.sessionId.trim()) {
          targetSessionId = args.sessionId.trim();
          const s = this.deps.storage.getSession(targetSessionId);
          label = s ? `Session "${s.title}"` : `Session ${targetSessionId}`;
        } else if (typeof args.sessionTitle === "string" && args.sessionTitle.trim()) {
          const match = this.deps.listHarnessSessions?.(args.sessionTitle.trim(), 5)?.[0];
          if (!match) return { output: `Session matching "${args.sessionTitle}" not found.`, isError: true };
          targetSessionId = match.id;
          label = `Session "${match.title}"`;
        } else {
          const s = this.deps.storage.getSession(targetSessionId);
          if (s) label = `Session "${s.title}"`;
        }
        const statusLine = this.deps.checkHarnessStatus
          ? await this.deps.checkHarnessStatus(targetSessionId)
          : label;
        const lines: string[] = [statusLine];
        if (targetBotId) {
          try {
            const works = this.deps.botTeamService.coord.listWorks({ botId: targetBotId, limit: 4 });
            if (works.length > 0) {
              lines.push("Recent works: " + works.map((w) => `#${w.workRef}[${w.status}] ${(w.resultSummary || w.goal).slice(0, 90)}`).join(" | "));
            }
          } catch { /* ignore */ }
        }
        try {
          const msgs = this.deps.storage.listRecentMessages(targetSessionId, limit * 2, { includeHidden: false });
          const digest: string[] = [];
          for (const m of msgs) {
            if (m.meta?.kind === "dot_call_summary") continue;
            const txt = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ").replace(/\s+/g, " ").trim();
            if (!txt) continue;
            digest.push(`${m.role === "user" ? "User" : "Assistant"}: ${txt.slice(0, 260)}`);
          }
          if (digest.length > 0) {
            lines.push("Messages:\n" + digest.slice(-limit).join("\n"));
          } else {
            lines.push("Messages: (empty)");
          }
        } catch { /* ignore */ }
        return { output: lines.join("\n").slice(0, 2800) };
      }
      if (name === "RunChoruxTask") {
        if (!topicGuard.claimDedupe(name, args)) {
          return { output: "Already triggered moments ago — no duplicate created.", queued: true };
        }
        const title = String(args.title ?? "Правка по голосу").trim() || "Правка по голосу";
        const instructionBase = String(args.instruction ?? title).trim() || title;
        const instruction = instructionBase + buildGlideHandoffBlock();
        if (!this.deps.runHarnessTask) {
          return { output: "Harness task runner is unavailable.", isError: true };
        }
        let targetSessionId = record.activeSessionId;
        if (args.createNew && this.deps.createHarnessSession) {
          const created = this.deps.createHarnessSession({
            title,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          });
          targetSessionId = created.id;
        } else if (typeof args.sessionId === "string" && args.sessionId.trim()) {
          targetSessionId = args.sessionId.trim();
        } else if (typeof args.sessionTitle === "string" && args.sessionTitle.trim()) {
          const match = this.deps.listHarnessSessions?.(args.sessionTitle.trim(), 5)?.[0];
          if (match) targetSessionId = match.id;
        } else if (scope === "dot" && record.activeSessionId === session.id && this.deps.createHarnessSession) {
          // From Dot call without an explicit harness session, create a clean project session.
          const created = this.deps.createHarnessSession({ title });
          targetSessionId = created.id;
        }
        const res = await this.deps.runHarnessTask(targetSessionId, instruction, title);
        if (res.ok) {
          const ref = `T${record.launchedWorks.length + 1}`;
          record.launchedWorks.push({ workRef: ref, title });
        }
        return { output: `${res.message} (sessionId=${targetSessionId})`, isError: !res.ok, queued: res.ok };
      }
      if (name === "CheckWorkspaceStatus") {
        const status = this.deps.checkHarnessStatus
          ? await this.deps.checkHarnessStatus(record.activeSessionId)
          : `Session "${session.title}" in ${session.cwd}`;
        return { output: status };
      }
      if (name === "StopChoruxRun") {
        const stopped = this.deps.stopHarnessRun ? await this.deps.stopHarnessRun(record.activeSessionId) : false;
        return { output: stopped ? "Current run stopped." : "No active run to stop." };
      }
      if (name === "NavigateChoruxUI") {
        let workspaceMode: "harness" | "bots" | "dot" | undefined =
          args.workspaceMode === "harness" || args.workspaceMode === "bots" || args.workspaceMode === "dot"
            ? args.workspaceMode
            : undefined;
        let targetSessionId = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : undefined;
        if (!targetSessionId && typeof args.sessionTitle === "string" && args.sessionTitle.trim()) {
          const match = this.deps.listHarnessSessions?.(args.sessionTitle.trim(), 5)?.[0];
          if (match) {
            targetSessionId = match.id;
            workspaceMode = workspaceMode ?? "harness";
          }
        }
        let targetBotId: string | undefined;
        if (typeof args.botName === "string" && args.botName.trim()) {
          const needle = args.botName.trim().toLowerCase();
          const hit = this.deps.botStore.listBots().find((b) => b.name.toLowerCase().includes(needle));
          if (hit) {
            targetBotId = hit.id;
            workspaceMode = workspaceMode ?? (hit.isDot ? "dot" : "bots");
            if (hit.sessionId) record.activeSessionId = hit.sessionId;
          }
        } else if (targetSessionId) {
          record.activeSessionId = targetSessionId;
        } else if (workspaceMode === "dot") {
          record.activeSessionId = resolveDotContext().dotSession.id;
        }
        const validPanels = new Set(["chat", "browser", "files", "terminal", "diff", "tasks", "usage", "activity", "settings", "none"]);
        const panel = typeof args.panel === "string" && validPanels.has(args.panel)
          ? (args.panel as "chat" | "browser" | "files" | "terminal" | "diff" | "tasks" | "usage" | "activity" | "settings" | "none")
          : undefined;
        this.deps.broadcast({
          type: "ui.navigate",
          ...(workspaceMode ? { workspaceMode } : {}),
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(targetBotId ? { botId: targetBotId } : {}),
          ...(panel ? { panel } : {}),
          focusApp: Boolean(args.focusApp),
        });
        return { output: JSON.stringify({ ok: true, workspaceMode, sessionId: targetSessionId, botId: targetBotId, panel, activeSessionId: record.activeSessionId }) };
      }
      if (name === "SendToDot") {
        if (!topicGuard.claimDedupe(name, args)) {
          return { output: "Already sent moments ago — no duplicate created.", queued: true };
        }
        const message = (String(args.message ?? "").trim()) + buildGlideHandoffBlock();
        if (!message.trim()) return { output: "Message is required.", isError: true };
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : message.slice(0, 48);
        const routing_mode = args.routing_mode === "economy" || args.routing_mode === "balanced" || args.routing_mode === "quality"
          ? args.routing_mode : "economy";
        const { dotSession, dotRuntime } = resolveDotContext();
        if (dotRuntime?.spawnBackgroundWork) {
          const res = await dotRuntime.spawnBackgroundWork({ title, goal: message, routing_mode });
          const ref = /#(W\d+)/.exec(res.content)?.[1];
          if (!res.isError && ref) {
            topicGuard.register(`work:${ref}`);
            record.launchedWorks.push({ workRef: ref, title });
            this.appendCallMessage(dotSession.id, "assistant", `Задача · ${title}`, {
              kind: "dot_voice_work_launched",
              workRef: ref,
              title,
              callId,
            });
          }
          return { output: res.content, isError: res.isError, workRef: ref, queued: !res.isError };
        }
        this.appendCallMessage(dotSession.id, "user", message, { kind: "dot_voice_note", callId, fromVoice: true });
        return { output: "Delivered message to Dot." };
      }

      if (!runtime) return { output: "Bot tools unavailable.", isError: true };
      if (!topicGuard.claimDedupe(name, args)) {
        return { output: "Already triggered moments ago — no duplicate created.", queued: true };
      }
      if (name === "SpawnBackgroundWork" && runtime.spawnBackgroundWork) {
        const title = String(args.title ?? "Background task");
        const goal = String(args.goal ?? title) + buildGlideHandoffBlock();
        const routing_mode = args.routing_mode === "economy" || args.routing_mode === "balanced" || args.routing_mode === "quality"
          ? args.routing_mode : "economy";
        const res = await runtime.spawnBackgroundWork({ title, goal, routing_mode });
        const ref = /#(W\d+)/.exec(res.content)?.[1];
        if (!res.isError && ref) {
          topicGuard.register(`work:${ref}`);
          record.launchedWorks.push({ workRef: ref, title });
          this.appendCallMessage(session.id, "assistant", `Задача · ${title}`, {
            kind: "dot_voice_work_launched",
            workRef: ref,
            title,
            callId,
          });
        }
        return { output: res.content, isError: res.isError, workRef: ref, queued: !res.isError };
      }
      if (name === "DelegateWork") {
        const to = String(args.to ?? "");
        const goal = String(args.goal ?? "") + buildGlideHandoffBlock();
        const res = await runtime.delegateWork({ to, goal, async: true });
        const ref = /#(W\d+)/.exec(res.content)?.[1];
        if (!res.isError && ref) {
          topicGuard.register(`work:${ref}`);
          const shortTitle = to ? `${to}: ${goal.slice(0, 60)}` : goal.slice(0, 60);
          record.launchedWorks.push({ workRef: ref, title: shortTitle });
          this.appendCallMessage(session.id, "assistant", `Задача · ${shortTitle}`, {
            kind: "dot_voice_work_launched",
            workRef: ref,
            title: shortTitle,
            callId,
          });
        }
        return { output: res.content, isError: res.isError, workRef: ref, queued: !res.isError };
      }
      if (name === "ListBots") {
        return { output: await runtime.listBotsAndGroups() };
      }
      if (name === "GetBudgetStatus" && runtime.getBudgetStatus) {
        return { output: await runtime.getBudgetStatus() };
      }
      if (name === "CancelWork") {
        const res = await runtime.cancelWork({ target: String(args.target ?? ""), reason: typeof args.reason === "string" ? args.reason : undefined });
        return { output: res.content, isError: res.isError };
      }
      if (name === "RequestIntegration" && runtime.requestIntegration) {
        const res = await runtime.requestIntegration({
          kind: (args.kind === "browser_login" || args.kind === "mcp" || args.kind === "skill" ? args.kind : "connector"),
          target: String(args.target ?? ""),
          reason: String(args.reason ?? ""),
          access: args.access === "act" ? "act" : "read",
        });
        return { output: res.content, isError: res.isError };
      }
      return { output: `Unknown voice tool: ${name}`, isError: true };
    };

    const runTextTurn = async (text: string): Promise<string> => {
      const llm = this.deps.sessionProvider(session);
      if (scope === "harness") {
        if (llm.id === "mock") {
          if (/правк|измени|поправь|сделай|добавь|исправь|edit|fix|update/i.test(text) && this.deps.runHarnessTask) {
            await this.deps.runHarnessTask(session.id, text, text.slice(0, 48));
            socket.sendJson({ type: "tool.event", name: "RunChoruxTask", status: "queued", summary: text.slice(0, 80) });
            return "Принял, вношу правки в фоне. Можем обсуждать дальше.";
          }
          return `Слышу тебя! Работаю в сессии «${displayName}». Расскажи, что поправить или обсудить.`;
        }
        const raw = await completeText(
          llm,
          [{ role: "user", content: [{ type: "text", text }] }],
          {
            effort: "standard",
            maxTokens: 280,
            signal: AbortSignal.timeout(25_000),
            systemStatic: buildChoruxVoiceSystemPrompt(displayName, session.cwd),
          },
        );
        return cleanForSpeech(raw);
      }
      const rosterSummary = this.deps.botStore.listBots().map((b) => `${b.name} (${b.role})`).join(", ");
      if (llm.id === "mock") {
        if (!/^\[?Фоновая задача/i.test(text) && /фон|исслед|проверь|запуст|сделай|research|audit|check/i.test(text) && runtime?.spawnBackgroundWork) {
          const res = await runtime.spawnBackgroundWork({
            title: text.slice(0, 48),
            goal: text,
            routing_mode: "economy",
          });
          const ref = /#(W\d+)/.exec(res.content)?.[1];
          if (ref) socket.sendJson({ type: "tool.event", name: "SpawnBackgroundWork", status: "queued", workRef: ref, summary: text.slice(0, 80) });
          return ref
            ? "Принял, поставил задачу в фон на экономичной модели. Продолжаем — как будет готово, сообщу."
            : "Принял, поставил в фон. Поехали дальше.";
        }
        return `Слышу тебя! Сейчас у нас в команде: ${rosterSummary}. Скажи, что поставить в фон или проверить.`;
      }
      const voiceSystem = buildDotVoiceSystemPrompt(displayName, `Team roster: ${rosterSummary}`);
      const raw = await completeText(
        llm,
        [{ role: "user", content: [{ type: "text", text }] }],
        {
          effort: "standard",
          maxTokens: 280,
          signal: AbortSignal.timeout(25_000),
          systemStatic: voiceSystem,
        },
      );
      return cleanForSpeech(raw);
    };

    const tools = scope === "harness" ? buildChoruxVoiceToolDeclarations() : buildDotVoiceToolDeclarations();
    const callContext = scope === "harness"
      ? this.buildHarnessCallContext(session)
      : this.buildRecentCallContext(session.id);
    const systemPrompt = scope === "harness"
      ? buildChoruxVoiceSystemPrompt(displayName, session.cwd, callContext, { localLive: provider === "local-live" })
      : buildDotVoiceSystemPrompt(displayName, callContext, { localLive: provider === "local-live" });

    const streamTextTurn = async function* (
      this: void,
      text: string,
      signal: AbortSignal,
      history: Array<{ role: "user" | "assistant"; text: string }>,
    ): AsyncIterable<LlmStreamEvent> {
      const llm = fastProvider();
      if (llm.id === "mock") {
        if (scope === "harness") {
          yield { type: "text_delta", text: `Слышу тебя! Готов обсуждать правки по «${displayName}».` };
          yield { type: "done", stopReason: "end_turn" };
          return;
        }
        const rosterSummary = store.listBots().map((b) => `${b.name} (${b.role})`).join(", ");
        if (!/^\[?Фоновая задача/i.test(text) && /фон|исслед|проверь|запуст|сделай|research|audit|check/i.test(text) && runtime?.spawnBackgroundWork) {
          yield {
            type: "tool_call",
            id: id("tc"),
            name: "SpawnBackgroundWork",
            input: { title: text.slice(0, 48), goal: text, routing_mode: "economy" },
          };
          return;
        }
        yield { type: "text_delta", text: `Слышу тебя! Сейчас у нас в команде: ${rosterSummary}. ` };
        yield { type: "text_delta", text: "Скажи, что поставить в фон или проверить." };
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      const messages = [
        ...history.map((m) => ({ role: m.role, content: [{ type: "text" as const, text: m.text }] })),
        { role: "user" as const, content: [{ type: "text" as const, text }] },
      ];
      const toolDefs = tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters,
      }));
      yield* llm.stream({
        systemStatic: systemPrompt,
        systemDynamic: "",
        messages,
        tools: toolDefs,
        effort: "standard",
        thinkingBudget: 0,
        maxTokens: 200,
        signal,
        sessionId: session.id,
      });
    };

    const fastProvider = () => this.deps.fastVoiceProvider
      ? this.deps.fastVoiceProvider(session)
      : this.deps.sessionProvider(session);
    const store = this.deps.botStore;

    const apiKey = provider === "gemini-live"
      ? this.deps.resolveCloudKey("gemini")?.apiKey
      : provider === "openai-realtime"
        ? this.deps.resolveCloudKey("openai")?.apiKey
        : undefined;

    try {
      await adapter.connect({
        botName: displayName,
        systemPrompt,
        tools,
        voice: opts.voice,
        apiKey,
        executeTool,
        runTextTurn,
        streamTextTurn,
        transcribePcm16: this.deps.transcribePcm16,
        synthesizeTts: this.deps.synthesizeTts,
      });
      record.connectedAt = now();
      record.uiCallState = "listening";
      this.syncCallPill(record, true);
      socket.sendJson({
        type: "call.ready",
        provider,
        model: adapter.model,
        botId: botIdField,
        botName: displayName,
        callId,
        scope,
        sessionId: session.id,
        localStt: this.deps.hasLocalStt(),
        localTts: hasLocalMacTts() || provider === "local-live",
        cuesReady: provider === "local-live",
      });
      if (opts.skydive) {
        void record.skydive.setEnabled(true).catch(() => undefined);
      } else {
        socket.sendJson({ type: "skydive.state", state: record.skydive.getState() });
      }
      const shouldGreet = opts.greetFirst ?? (Math.random() < 0.65);
      if (shouldGreet) {
        const sample = PROACTIVE_RU_GREETINGS[Math.floor(Math.random() * PROACTIVE_RU_GREETINGS.length)];
        record.greetingTimer = setTimeout(() => {
          const cur = this.activeCalls.get(callKey);
          if (!cur || cur.callId !== callId || cur.turns > 0 || cur.userSpoke || cur.pendingHangup) return;
          const isCloud = provider === "gemini-live" || provider === "openai-realtime";
          const greetingText = isCloud
            ? `[Call just connected. Pick up warmly with a super short 2–4 word casual Russian greeting like «${sample}» and stop speaking to listen. Never mention this note.]`
            : sample;
          void cur.adapter.send({ type: "text.inject", role: "system", requestReply: true, text: greetingText }).catch(() => undefined);
        }, 320);
      }
      return record;
    } catch (err) {
      record.skydive.dispose();
      if (this.activeCalls.get(callKey)?.callId === callId) {
        this.activeCalls.delete(callKey);
      }
      socket.sendJson({ type: "error", message: err instanceof Error ? err.message : String(err) });
      socket.sendJson({ type: "call.state", state: "error", detail: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  async handleClientEvent(callKeyOrId: string, event: VoiceClientEvent): Promise<void> {
    const rec = this.resolveCallRecord(callKeyOrId);
    if (!rec) return;
    if (event.type === "session.close") {
      await this.endCall(rec.callKey);
      return;
    }
    if (event.type === "call.ui_sync") {
      const wasMuted = rec.muted;
      rec.muted = Boolean(event.muted);
      if (event.callState) rec.uiCallState = event.callState;
      if (typeof event.elapsedSec === "number") rec.elapsedSec = Math.max(0, Math.round(event.elapsedSec));
      if (typeof event.level === "number") rec.level = Math.max(0, Math.min(1, event.level));
      const stateChanged = wasMuted !== rec.muted;
      this.syncCallPill(rec, stateChanged);
      // When user unmutes after a completed muted mission, deliver the spoken summary smoothly.
      if (wasMuted && !rec.muted && rec.pendingReport) {
        const pending = rec.pendingReport;
        rec.pendingReport = undefined;
        rec.pillAttention = "";
        rec.pillStatus = "";
        this.syncCallPill(rec, true);
        if (rec.unmuteDeliverTimer) clearTimeout(rec.unmuteDeliverTimer);
        rec.unmuteDeliverTimer = setTimeout(() => {
          rec.unmuteDeliverTimer = undefined;
          if (this.activeCalls.get(rec.callKey)?.callId !== rec.callId) return;
          void rec.adapter.send({
            type: "text.inject",
            role: "system",
            requestReply: true,
            text: `[User just unmuted their microphone and is back! Deliver a concise, natural spoken summary in Russian of the completed mission «${pending.title}»: ${pending.summary.slice(0, 420)}]`,
          }).catch(() => undefined);
        }, 1_400);
      }
      return;
    }
    if (event.type === "skydive.toggle") {
      const enabled = Boolean(event.enabled);
      await rec.skydive.setEnabled(enabled);
      this.syncCallPill(rec, true);
      if (enabled) {
        void rec.adapter.send({
          type: "text.inject",
          role: "system",
          requestReply: false,
          text: "[Glide is now ON and streaming live 2-FPS screen frames. For any UI goal (clicking links/emails, typing/pasting into fields, multi-step browsing), call GlideRunGoal IMMEDIATELY (non-blocking). For direct open/scroll/paste/press commands, call GlideAct.]",
        }).catch(() => undefined);
      }
      return;
    }
    if (event.type === "skydive.stop") {
      await rec.skydive.emergencyStop(event.reason || "user_button");
      this.syncCallPill(rec, true);
      return;
    }
    if (event.type === "playback.drained") {
      if (rec.pendingHangup) await this.endCall(rec.callKey, rec.callId);
      return;
    }
    await rec.adapter.send(event);
  }

  async injectText(callKeyOrId: string | undefined, text: string, requestReply = true): Promise<boolean> {
    const rec = this.resolveCallRecord(callKeyOrId);
    if (!rec) return false;
    await rec.adapter.send({ type: "text.inject", text, role: "user", requestReply });
    return true;
  }

  async notifyPendingPrompt(
    sessionId: string,
    prompt: { kind: "approval" | "ask"; requestId: string; title: string; summary: string; options?: string[] },
  ): Promise<boolean> {
    const rec = this.activeCalls.get(`session:${sessionId}`) ?? [...this.activeCalls.values()][0];
    if (!rec) return false;
    rec.pillAttention = "need_user";
    rec.pillStatus = prompt.kind === "approval" ? "Нужно подтверждение" : "Вопрос агента";
    this.syncCallPill(rec, true);
    const opts = prompt.options?.length ? ` Options: ${prompt.options.slice(0, 4).join(" / ")}.` : "";
    const cue = prompt.kind === "approval"
      ? `[PENDING APPROVAL in sessionId=${sessionId}: "${prompt.title}" — ${prompt.summary.slice(0, 220)}. Briefly ask the user aloud in Russian if they approve it, and ONLY call ResolveApproval after their explicit confirmation.]`
      : `[PENDING QUESTION in sessionId=${sessionId}: "${prompt.title}" — ${prompt.summary.slice(0, 220)}.${opts} Briefly ask the user aloud in Russian and call AnswerAgentQuestion with their reply.]`;
    await rec.adapter.send({ type: "text.inject", role: "system", requestReply: true, text: cue }).catch(() => undefined);
    return true;
  }

  async notifyHarnessRunSettled(
    sessionId: string,
    payload: { summary?: string; error?: string },
  ): Promise<boolean> {
    const rec = this.activeCalls.get(`session:${sessionId}`) ?? [...this.activeCalls.values()][0];
    if (!rec) return false;
    const text = payload.summary
      ? `Правка в Chorux завершена: ${payload.summary.slice(0, 320)}`
      : `Правка в Chorux завершилась с ошибкой: ${payload.error ?? "неизвестная ошибка"}`;
    this.deliverCompletionToCall(rec, {
      toolName: "RunChoruxTask",
      callId: `harness:${sessionId}`,
      title: "Задача Chorux",
      summary: text,
    });
    return true;
  }

  async notifyWorkSettled(
    botId: string,
    payload: { workRef: string; goal: string; summary?: string; error?: string; question?: string },
  ): Promise<boolean> {
    const rec = this.resolveCallRecord(botId) ?? [...this.activeCalls.values()][0];
    if (!rec) return false;
    const topic = `work:${payload.workRef}`;
    const version = rec.topicGuard.register(topic);
    if (!rec.topicGuard.isLatest(topic, version)) return false;
    const text = payload.question
      ? `Фоновая задача ждёт ответа: ${payload.question}`
      : payload.summary
        ? `Фоновая задача готова: ${payload.summary.slice(0, 320)}`
        : `Фоновая задача завершилась с ошибкой: ${payload.error ?? "неизвестная ошибка"}`;
    this.deliverCompletionToCall(rec, {
      toolName: payload.workRef,
      callId: payload.workRef,
      title: payload.goal.slice(0, 48),
      summary: text,
      needUser: Boolean(payload.question),
    });
    return true;
  }

  async endCall(callKeyOrId: string, callId?: string): Promise<void> {
    const rec = this.resolveCallRecord(callKeyOrId);
    if (!rec) return;
    // Prevent a delayed close from a previous socket from terminating a newly switched call.
    if (callId && rec.callId !== callId) return;
    this.activeCalls.delete(rec.callKey);
    rec.unsubPill?.();
    rec.unsubPill = undefined;
    void rec.skydive.updateCallPill({ active: false }).catch(() => undefined);
    if (rec.keepaliveTimer) {
      clearInterval(rec.keepaliveTimer);
      rec.keepaliveTimer = undefined;
    }
    if (rec.unmuteDeliverTimer) {
      clearTimeout(rec.unmuteDeliverTimer);
      rec.unmuteDeliverTimer = undefined;
    }
    rec.skydive.dispose();
    if (rec.greetingTimer) {
      clearTimeout(rec.greetingTimer);
      rec.greetingTimer = undefined;
    }
    if (rec.hangupTimer) {
      clearTimeout(rec.hangupTimer);
      rec.hangupTimer = undefined;
    }
    const durationSec = rec.connectedAt ? Math.max(1, Math.round((now() - rec.connectedAt) / 1000)) : 0;
    try { await rec.adapter.close(); } catch { /* ignore */ }
    if (rec.connectedAt && (rec.transcript.length > 0 || rec.launchedWorks.length > 0 || durationSec >= 2)) {
      const mm = String(Math.floor(durationSec / 60)).padStart(2, "0");
      const ss = String(durationSec % 60).padStart(2, "0");
      const label = rec.provider === "gemini-live"
        ? "Gemini Live"
        : rec.provider === "openai-realtime"
          ? "OpenAI Realtime"
          : rec.provider === "local-live"
            ? "Local Live (MLX)"
            : "Local";
      const summary = await this.summarizeTranscript(rec.sessionId, rec.transcript);
      this.appendCallMessage(
        rec.sessionId,
        "assistant",
        `Голосовой звонок завершён · ${mm}:${ss} · ${label}`,
        {
          kind: "dot_call_summary",
          scope: rec.scope,
          durationSec,
          provider: rec.provider,
          turnCount: rec.transcript.length,
          ...(summary ? { summary } : {}),
          ...(rec.launchedWorks.length > 0 ? { launchedWorks: rec.launchedWorks } : {}),
          ...(rec.glideTrace.length > 0 ? { glideTrace: rec.glideTrace.slice(-40) } : {}),
          transcript: rec.transcript,
        },
      );
    }
    try { rec.closeSocket(); } catch { /* ignore */ }
  }

  async closeAll(): Promise<void> {
    for (const key of [...this.activeCalls.keys()]) {
      await this.endCall(key);
    }
  }
}
