import { REPOSITORY, REPOSITORY_URL } from "./github";

export const SITE = {
  name: "Chorux",
  version: "0.6.1",
  channel: "release",
  tagline: "The harness is the product.",
  repo: REPOSITORY,
  repoUrl: REPOSITORY_URL,
  docsRepoUrl: `${REPOSITORY_URL}/tree/main/docs`,
  issuesUrl: `${REPOSITORY_URL}/issues`,
  releasesUrl: `${REPOSITORY_URL}/releases`,
} as const;

export const NAV = [
  { label: "Docs", to: "/docs" },
  { label: "Providers", to: "/providers" },
  { label: "Ultracode", to: "/ultracode" },
  { label: "Roadmap", to: "/roadmap" },
  { label: "Changelog", to: "/changelog" },
];

export const PROVIDERS = [
  {
    label: "OpenCode Zen",
    protocol: "OpenAI-compatible",
    baseUrl: "https://opencode.ai/zen/v1",
    defaultModel: "deepseek-v4.1-flash",
    env: "OPENCODE_API_KEY",
    note: "First-class preset. Auth is importable from a local OpenCode install.",
  },
  {
    label: "Anthropic",
    protocol: "Messages API",
    baseUrl: "api.anthropic.com",
    defaultModel: "claude-sonnet-5",
    env: "ANTHROPIC_API_KEY",
    note: "Native streaming, thinking blocks, two prompt-cache breakpoints.",
  },
  {
    label: "OpenAI",
    protocol: "Chat Completions",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4",
    env: "OPENAI_API_KEY",
    note: "Responses API models are not wired yet.",
  },
  {
    label: "OpenRouter",
    protocol: "OpenAI-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-5.4-mini",
    env: "OPENROUTER_API_KEY",
    note: "One key, most of the catalogue.",
  },
  {
    label: "DeepSeek",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-v4-flash",
    env: "DEEPSEEK_API_KEY",
    note: "Cheap worker model for swarms.",
  },
  {
    label: "Google Gemini",
    protocol: "Gemini API",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-4-hydrogen",
    env: "GEMINI_API_KEY",
    note: "Native Gemini v1beta streaming, thinking, multimodal tool calling & 1M context.",
  },
  {
    label: "xAI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-4.5",
    env: "XAI_API_KEY",
    note: "",
  },
  {
    label: "Groq",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "openai/gpt-oss-120b",
    env: "GROQ_API_KEY",
    note: "Fast, open-weight workers.",
  },
  {
    label: "Mistral",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-large-latest",
    env: "MISTRAL_API_KEY",
    note: "",
  },
  {
    label: "Together AI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.together.xyz/v1",
    defaultModel: "deepseek-ai/DeepSeek-V4.1-Flash",
    env: "TOGETHER_API_KEY",
    note: "",
  },
  {
    label: "Fireworks AI",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    defaultModel: "deepseek-v4p1-flash",
    env: "FIREWORKS_API_KEY",
    note: "",
  },
  {
    label: "Cerebras",
    protocol: "OpenAI-compatible",
    baseUrl: "https://api.cerebras.ai/v1",
    defaultModel: "gpt-oss-120b",
    env: "CEREBRAS_API_KEY",
    note: "",
  },
  {
    label: "NVIDIA NIM",
    protocol: "OpenAI-compatible",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultModel: "deepseek-v4.1-flash",
    env: "NVIDIA_API_KEY",
    note: "",
  },
  {
    label: "Ollama",
    protocol: "OpenAI-compatible",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen3-coder:30b",
    env: "OLLAMA_API_KEY",
    note: "Local. No key required.",
    local: true,
  },
  {
    label: "LM Studio",
    protocol: "OpenAI-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "qwen/qwen3-coder-30b",
    env: "LMSTUDIO_API_KEY",
    note: "Local. No key required.",
    local: true,
  },
  {
    label: "Custom endpoint",
    protocol: "OpenAI-compatible",
    baseUrl: "any base URL",
    defaultModel: "any model id",
    env: "CUSTOM_API_KEY",
    note: "Anything that speaks /chat/completions.",
  },
  {
    label: "Offline demo",
    protocol: "mock",
    baseUrl: "in-process",
    defaultModel: "mock-chorux-1",
    env: "—",
    note: "Deterministic provider for UI work and e2e.",
    local: true,
  },
];

export const LINEAGE = [
  {
    from: "Claude Code",
    took: [
      "The 24-tool surface and the golden-seven rule",
      "Two-block prompt caching with an immutable prefix",
      "Read-before-Edit with content hashes",
      "Spill-to-file instead of head/tail truncation",
      "Three-layer compaction with a nine-section digest",
    ],
    skipped: "The closed harness. No proprietary source was copied; the implementation is clean-room and tested against the wire protocol.",
  },
  {
    from: "OpenCode",
    took: [
      "Bun + TypeScript monorepo with a local server and client split",
      "SQLite for sessions and raw history",
      "Tauri as the desktop shell",
      "Provider configuration shape, and auth import from an existing install",
    ],
    skipped: "The TUI, and a system prompt that ships every tool schema on every turn.",
  },
  {
    from: "Codex",
    took: [
      "A stateful server, so a run survives a closed window",
      "A goal state machine with bounded autonomous loops",
      "An independent verifier that can reject work",
    ],
    skipped: "Head/tail truncation of long tool output. We spill to a file and hand back head, tail and a structure map.",
  },
  {
    from: "Pi",
    took: [
      "A small, legible loop you can read in one sitting",
      "A minimal worker prompt, so a fleet starts instantly",
    ],
    skipped: "Its deliberate omissions. Checkpoints, permissions, compaction and orchestration are the job here.",
  },
];

export const FAQ = [
  {
    q: "Is Chorux a fork of Claude Code?",
    a: "No. It is an independent implementation written against public behaviour and observable wire formats. The parts that make Claude Code pleasant — the tool names, the read-before-edit law, the compaction strategy — are reimplemented and covered by our own tests. No proprietary source is vendored.",
  },
  {
    q: "Do I need a Claude subscription?",
    a: "No. Chorux talks to any provider you bring: Anthropic, OpenAI, OpenRouter, DeepSeek, Gemini, xAI, Groq, Mistral, Together, Fireworks, Cerebras, NVIDIA NIM, or a local Ollama or LM Studio endpoint. If you already use OpenCode, its saved credentials can be imported from Settings.",
  },
  {
    q: "What is Ultracode?",
    a: "An orchestration mode. Your turn becomes a small JavaScript script that runs in a capability-limited VM and spawns workers through spawnAgent, runTeam and verifyDiff. Workers run in parallel behind write-scope locks, isolated worktrees merge back, and a verifier is mandatory before the run reports success.",
  },
  {
    q: "Why Tauri instead of Electron?",
    a: "The shell only has to start a process and host a web view. Tauri 2 compiles to a small native binary that launches the bundled Bun server, waits for a health check, and loads the same-origin UI. Quitting the app stops the sidecar.",
  },
  {
    q: "Does it work offline?",
    a: "With Ollama or LM Studio, yes. There is also a deterministic mock provider (CHORUX_MOCK=1) that writes a small dashboard, serves it and opens the canvas — the e2e suite runs on it.",
  },
  {
    q: "Is my code sent anywhere besides my provider?",
    a: "No. The server binds to loopback, there is no telemetry and no account. Keys live in local SQLite inside a 0700 data directory and the API only ever returns hasKey, never the key itself.",
  },
  {
    q: "Windows and Linux?",
    a: "macOS Apple Silicon (M1–M5), Intel Mac, and Windows x64 installers ship in GitHub Releases. Linux packages are on the global roadmap; today Linux runs from source with bun run dev.",
  },
  {
    q: "When does it go open source?",
    a: "The source is public under MIT. The website reads the live count from GitHub.",
  },
];

export const HONEST = [
  { area: "Parallel workers", chorux: "Ultracode pool, 16 by default, hard cap 1,000", other: "Ask for it, or run two terminals" },
  { area: "Verification", chorux: "Mandatory verifier per run, scoped diff review", other: "Rarely, if at all" },
  { area: "Checkpoints", chorux: "Shadow-git snapshot before every write, one-click restore", other: "Manual git, or nothing" },
  { area: "Long output", chorux: "Spilled to disk with head, tail and a structure map", other: "Truncated in the middle" },
  { area: "Context pressure", chorux: "Micro, auto and full compaction, with a circuit breaker", other: "A warning, then an error" },
  { area: "Desktop shell", chorux: "Tauri 2, native binary, bundled Bun sidecar", other: "Electron, or a terminal window" },
  { area: "Vendor lock-in", chorux: "17 provider presets, custom base URL, local models", other: "One vendor" },
  { area: "OS sandbox", chorux: "Not yet — dangerous commands ask first", other: "Varies; often the same gap" },
];

export interface ChangelogEntry {
  version: string;
  date: string;
  tag: string;
  title?: string;
  highlights?: string[];
  items: string[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "0.6.1",
    date: "2026-12-24",
    tag: "patch",
    title: "Visible Reports Fix in Summary & Dot Views + Preview Polish",
    highlights: ["Reports Always Visible", "Voice Note Fix", "Dot Preview Polish", "Unit Tests"],
    items: [
      "Fixed disappearing reports swallowed into Thinking (`chat-grouping.ts`, `Chat.tsx`, `BotsShell.tsx`): standalone messages (`dot_voice_note`, `dot_call_summary`, `proactive_update`, `worker_routine_report`, `routine_attention`, `approval-decision`), hidden background triggers, and completed terminal replies now always stay directly visible in chat instead of folding into collapsed `Note` steps.",
      "Attachment-only replies visible in Summary mode: assistant messages containing only screenshots or files (e.g. `GlideSendScreenshot`) are no longer skipped.",
      "Clean Dot/Bots collapsed report previews: stripped inline markdown markers (`**`, `__`, `` ` ``) from `.bot-archived-report-text`.",
    ],
  },
  {
    version: "0.6.0",
    date: "2026-12-23",
    tag: "major release",
    title: "Dot Orchestrator, Unified Live Voice & MacBook Notch Island, Glide v5 & Onboarding",
    highlights: ["Dot Orchestrator", "Live Voice + Notch Island", "120-Step Glide v5", "Voice Approvals", "First-Run Onboarding", "UI Polish"],
    items: [
      "Dot — Always-On Personal Orchestrator: switch cleanly between Chorux, Bots, and a single Dot conversation that delegates to specialist bots, tracks spend, syncs two-way with Telegram, delivers rich Folder Pack attachments, and keeps an expandable Activity drawer.",
      "Unified Live Voice & MacBook Notch Dynamic Island: call Dot, Chorux Harness, or any specialist Bot with Gemini Live, OpenAI Realtime, or optional Local Live Voice Pack. Molten Apple Liquid Glass wave capsule floats over chats with zero layout shift; native macOS Notch Dynamic Island fuses with hardware notches, surfaces Glide & multi-bot status, calls out aloud on blockers or finished muted-walkaway missions, and resolves Approvals (`ResolveApproval`) and Questions (`AnswerAgentQuestion`) by voice.",
      "Chorux Glide v5 (120-Step Autonomous Missions): native `chorux-ax-helper` now ships inside Apple Silicon & Intel macOS DMGs. Adds Unicode `paste` input, content-first Accessibility search, reliable Telegram/Chrome/Gmail switching, `GlideSendScreenshot` real image attachments, Dock filtering, anti-loop guards, and deep workspace handoff (`ReadSessionContext`, `NavigateChoruxUI`, `RunChoruxTask`, `SendToDot`).",
      "First-Run Provider Onboarding Modal: guides new users directly to connect Google Gemini (fast + unlocks Gemini Live & Glide), OpenCode / OpenCode Go (all frontier models + 1-click local import), ChatGPT Plus/Pro OAuth, Anthropic, OpenAI, OpenRouter, or local Ollama.",
      "Flagship UI Polish & Inline Header Telemetry: folds live run status and clickable token/cost telemetry into `.chat-head` (removing the extra secondary status bar), unifies beveled pill styling across dark & Paper Light themes, and brings the green GitHub Release updater inline in the sidebar.",
    ],
  },
  {
    version: "0.5.1",
    date: "2026-12-17",
    tag: "release",
    title: "Unified Work & Code Deliverables, Verified Cyrillic PDF/Charts & Reliability",
    highlights: ["Unified Work + Code Routing", "Verified Cyrillic PDF & Charts", "XLSX/CSV Verification", "Deliverable Cards", "Bot Restart Recovery"],
    items: [
      "Unified Single-Session Routing (`classifyTurnOutcome`): handles work, code, mixed, and read-only review turns inside one conversation across Russian & English prompts, attachments, and prior deliverables without resetting context or widening `permissions`.",
      "`Deliverable` Tool (`inspect_table`, `write_table`, `render_chart`, `render_pdf`): computes metrics programmatically (with zero-denominator, missing-value, and duplicate checks), renders PNG/SVG charts and versioned (`v1`, `v2`, ...) Cyrillic PDFs outside the git workspace, verifies XLSX/CSV totals and embedded PDF fonts/text extraction/all-page PNG bounds, quarantines CSV/PDF data as untrusted input, and kills child process groups cleanly on abort.",
      "Desktop Deliverable Cards & Server Restart Persistence: displays inline previews, version & verification badges, summaries, source labels, paths, Open, and Reveal buttons directly on assistant replies, surviving server and desktop restarts.",
      "Bot Coordination & Scheduler Hardening: recovers interrupted bot delegations and running automations cleanly after restarts and locks shared-session cron slots with `activePins`.",
    ],
  },
  {
    version: "0.5.0",
    date: "2026-12-17",
    tag: "major release",
    title: "Chorux Glide, Chief of Staff, Workspace Boards, Bot Missions, Multi-Model Routing & Natural Replies",
    highlights: ["Chorux Glide (macOS AX)", "Chief of Staff", "Tasks / Made / Usage", "Bot Missions", "Multi-Model Routing", "CLI Orchestrators"],
    items: [
      "Chorux Glide (`SuperComputer` + `chorux-ax-helper`): native macOS Accessibility & ScreenCaptureKit desktop controller with smooth ease-in-out cursor & floating HUD overlay (`drive`, `guide`, `background`, `dry-run`), zero-LLM EN/RU instant commands, configurable Decision Model (`Settings → Chorux Glide`), Esc kill-switch, strict password-manager/terminal exclusions, `VerifiedPlanExecutor` epoch fencing (F01–F12), and `DesktopControl` (`set_ax_value`, window-relative clicks, 15-step batches, per-app FIFO locks).",
      "Chief of Staff & Workspace Boards (`ChiefOfStaffBoard`, `TasksBoard`, `MadeBoard`, `UsageBoard`): mines EN/RU open loops from chats alongside approvals, questions, bot findings, and paused runs; adds a unified Kanban/list Tasks board, searchable Made gallery of files/briefs/reports, and 7–90d Usage & Cost analytics with CSV export.",
      "Autonomous Bot Missions & Hardened Scheduler: adds persistent `monitor` and `goal` cycles with checkpoints, seen-item dedupe, source rotation, live-evidence gates before `DONE`/`QUIET`, reversible feedback, manual browser handoff + `Continue` resume, concurrency locks, offline retry backoff, 60m error circuit breakers, and `35k` context rotation.",
      "Bot Multi-Model Tier Routing & Spend Guardrails: auto-routes bot turns across Mechanical, Creative, and Orchestrator tiers (`Balanced`, `Economy`, `Quality`, `Single`, `Custom`) with EN/RU fuzzy matching, daily USD/token limits, per-run caps, and auto-downgrade/warn/pause guardrails.",
      "CLI Orchestrators & Updated Model Catalog: detects local Codex, Claude Code, and Antigravity (`agy`) CLIs with live model discovery; adds the OpenCode Go preset and expands the zero-key OpenCode Zen free-tier lineup.",
      "Engine Intelligence, Natural Replies & Desktop Polish: adds subagent Context Briefs, oscillating Loop Guard, natural outcome-first final replies (no rigid template or empty \"nothing needed\" blocks), 90k/60k bot/routine context ceilings, 30-day browser cookie upgrades, Ego-Lite CDP detection, Obsidian (Linear) & Paper Light themes, fast-LLM session naming, and smooth auto-scroll fixes.",
    ],
  },
  {
    version: "0.4.0",
    date: "2026-12-06",
    tag: "release",
    title: "Credential Vault & 2FA TOTP, Watchers & Inbox, Power Mode, Teach-a-Task & Direct Bot Delete",
    highlights: ["Credential Vault + TOTP", "Watchers & Inbox", "Power & LaunchAgent", "Teach-a-Task", "Direct Bot Delete"],
    items: [
      "Encrypted Credential Vault & Live 2FA TOTP: stores logins and Base32 TOTP authenticator secrets in OS Keychain / AES-256-GCM storage with domain-matching rules and zero-leak Browser actions (`list_credentials`, `fill_credential`).",
      "24/7 Watchers & Proactive Inbox (`Watchers` tool + `Settings → Watchers & Inbox`): monitors web page diffs, RSS/Atom feeds, GitHub events, and incoming webhooks, routing alerts to Inbox or triggering bots automatically.",
      "Laptop Power Modes, Wake Catch-Up & macOS Daemon: adds `Performance`, `Balanced`, and `Eco` battery modes, Low Power Mode auto-pause, sleep/wake catch-up history, and 1-click macOS LaunchAgent daemon installation.",
      "Teach-a-Task Browser Recording (`Live Browser → Teach`) & Direct Bot Deletion: records interactive browser actions into reusable `SKILL.md` skills and adds quick hover delete + inline confirm buttons directly on Bots roster cards and workspace headers.",
    ],
  },
  {
    version: "0.3.1",
    date: "2026-12-05",
    tag: "release",
    title: "In-App Auto-Updater, FindSymbol, Skill Studio & Cost-Quality Mixer",
    highlights: ["Auto-Updater", "FindSymbol Index", "Affected Tests", "Claude/Cursor Import", "Skill Studio", "Mixer Presets"],
    items: [
      "In-App GitHub Auto-Updater: checks GitHub Releases every hour, verifies `SHA256SUMS`, shows a sidebar update badge and Settings progress bar, and performs atomic macOS `.dmg` or Windows `.exe` upgrades in 1 click.",
      "Instant Symbol Index (`FindSymbol`) & Affected Tests: locates TS/JS/Python/Rust/Go definitions in milliseconds via the search worker (`FindSymbol`) and targets `/verify` runs to directly impacted `*.test.*` / `*.spec.*` / `test_*.py` files first.",
      "Zero-Setup Claude Code / Cursor Migration & Skill Studio: imports project rules, Cursor/Claude skills, and MCP configs idempotently in 1 click, and packages any chat session into `.chorux/skills/<slug>/SKILL.md` via `/create-skill` or `Save session as Skill`.",
      "Cost-Quality Mixer Presets & UI Polish: added `Balanced`, `Speed / Economy`, and `Max Quality` routing presets, enabled `content-visibility: auto` on long transcripts, and fixed the `Settings.tsx` hook-order crash.",
    ],
  },
  {
    version: "0.3.0",
    date: "2026-12-05",
    tag: "major release",
    title: "Native Google Gemini, Engine Speed, Bots Reliability & UI Overhaul",
    highlights: ["Native Gemini /v1beta", "Fast-Model Routing", "Live LSP Diagnostics", "26x CustomSelect", "Social Tab Sharing"],
    items: [
      "Native Google Gemini & Global Model Refresh: switched the `google` preset to native `/v1beta` (`gemini-4-hydrogen` default), queried `/v1beta/models?pageSize=1000` with chat-model filtering, persisted live refreshed models for every provider via `POST /api/settings/providers/:providerId/models`, and added `Provider Quota` telemetry (`todayRequests`, `00:00 PT` daily reset countdown, Google 429 `RetryInfo`/`QuotaFailure` parsing, and `AI Studio usage` link).",
      "Core Engine Speed & Fast-Model Routing: added in-memory stale tool-result pruning (`pruneStaleToolResults`) before LLM requests and routed background compaction plus light exploration/research/summary subagents through `fastProviderForSession`.",
      "IDE-Grade Chat UX & Live Workspace Diagnostics: exposed cached workspace diagnostics (`GET /api/sessions/:sessionId/diagnostics`) with a one-click `Fix errors` banner in Composer, grouped consecutive exploration calls into expandable `ReadExploreCluster` pills, and added inline `+N / -M` diff stats with two-step revert confirmation on checkpoints.",
      "Unified Custom Graphite Selectors & Media Reliability: replaced all 26 native `<select>` elements with a portal-based `CustomSelect` (keyboard navigation, auto-flip, and portal click guards), persisted external `ReadTool` media into `attachmentsDir/read-media/`, added inline `<video>` playback cards and clean `ImageOff`/`Film` missing badges, and refined composer & Context Window layouts.",
      "Bots, Browser Session Inheritance & Hardening: shipped the Chrome Social Tab extension with `ShareBrowserSession` inheritance across `CreateBot`, fixed `SingletonLock` / `The browser closed.` recovery, prevented repetitive autopilot updates, added drag-to-reorder sidebar projects, and tightened ChatGPT/Keychain security, FTS5 search, and VAD voice guardrails.",
    ],
  },
  {
    version: "0.2.7",
    date: "2026-12-04",
    tag: "fix",
    title: "macOS ChatGPT OAuth Sign-In Fix",
    items: [
      "ChatGPT sign-in on macOS: stored oversized OAuth sessions atomically in an owner-only local file while preserving Keychain compatibility and surfacing clear errors for damaged auth records.",
    ],
  },
  {
    version: "0.2.6",
    date: "2026-12-02",
    tag: "bots beta",
    items: [
      "Full Bot Execution Visibility & Inline Tool Timeline: fixed Bots thread turn grouping across intermediate `tool_results` steps and added live `tool.start`/`tool.end` streaming with expandable `[✓] Actions X/Y >` drawers powered by `ToolCard` (full inputs, lazy outputs, diffs, and errors).",
      "Subagent, `#W` & Group Worker Trace Inspector: persisted `workerSessionId`, `durationMs`, and `toolCount` on delegated works and group turns, added `GET /api/bots/sessions/:sessionId/trace`, inline `Launched N subagents [done] >` strips, `[-] Skipped` cards for `[PASS]` group turns, and clickable trace logs in both chat and Activity inspector.",
      "Bots UI Refresh: added top avatar switcher bar (`BotTopAvatarStrip`) with live/unread badges, high-contrast warm user prompt bubbles, speaker headers with durations, and collapsible group round digests.",
    ],
  },
  {
    version: "0.2.5",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "DS-Bot team runtime & Chief Coordinator: ported Fei-Craft/DS-Bot (Apache-2.0) orchestration into `@chorux/bots` with 20 flat-schema tools, Chief bot management (`CreateBot`, `UpdateBot`, `StopBot`, `+ Chief`), SQLite `#W` Call & Return delegation ledger (`DelegateWork`, `AskBack`, `AnswerWork`, `NoteBot`), wait-cycle detection, and `request_id` idempotency.",
      "Multi-bot Group Chats: added shared group rooms (`Team Room` starter + `+ New group`), `admin` triage vs `everyone` mode with `[PASS]` skip support, multi-language `@Name` / `@all` autocomplete, pinned room notice, shared interactive Todos, and live speaker telemetry.",
      "Structured Markdown Memory, Archive Recall & Two-Way Telegram: added per-bot/group/team `MEMORY.md` + `[[topics]]` with BM25 search, secret & 14-day re-add guards, Memory inspector panel, `ReadOwnChat`/`ReadGroupChat` archive search, and 2-way Telegram long-polling bound to any Bot or Group.",
    ],
  },
  {
    version: "0.2.4",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "True 24/7 execution: removed the 500-step ceiling for unbounded runs in `QueryEngine`, lifted step caps (`24`/`40`) on Bot Agent and routine runs (relying on repeat-loop guards, user stops, and optional budgets instead), and added `/loop ... --forever` with restart-safe `deadline: null` persistence.",
      "Zero-token intelligent idle waiting: added the built-in `Wait` tool for local timers, file existence/changes, HTTP readiness/body checks, and local shell guards at 0 LLM tokens while emitting a calm `Waiting (0 tokens)` status and waking instantaneously if the operator sends a message.",
      "Live transparent token & cost telemetry: added per-turn `run.usage` streaming, expanded `estimateModelCost` pricing (DeepSeek R1/V3/chat, Kimi/Moonshot, Claude 3.5–5, GPT-4o/4.1/5/o3/o4, Gemini 2.5–3, Qwen, GLM including cloud OpenAI-compatible gateways), and added clickable spend pills with in/cached/out & session totals directly inside Chat and Bots.",
    ],
  },
  {
    version: "0.2.3",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Fixed Bots failing mid-research at worker step limits: added budget-warning and tool-free wrap-up synthesis (`finalizeOnBudget`), raised researcher budgets (`24` turns / `16` for team runs), and preserved collected URLs/tool digests in `extractWorkerSummary`.",
      "Fixed Kimi / Moonshot / OpenAI-compatible HTTP 400 (`tools.function.parameters.type is required and must be \"object\"`) by normalizing `oneOf` discriminated-union tool schemas into flat `{ type: \"object\", properties, required }` schemas.",
      "Added direct New File and New Folder creation in the Canvas Files browser (header toolbar and per-folder `+` actions) backed by conflict-safe `createOnly` writes and `/files/mkdir`.",
    ],
  },
  {
    version: "0.2.2",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Overnight provider resilience: fixed zero-retry `TimeoutError` handling, classified socket/network drops (`ECONNRESET`, `ETIMEDOUT`, `UND_ERR_*`), added multi-hour rate-limit waiting, stream inactivity timeouts, and HTTP 400 context-overflow auto-compaction.",
      "Bots stability & restart recovery: Tauri sends graceful `SIGTERM` and auto-respawns unexpected server exits; Chorux and Bots persist active runs (`engine`, `bot`, `swarm`, `goal`, `/loop`) in SQLite and resume them automatically on boot.",
    ],
  },
  {
    version: "0.2.1",
    date: "2026-12-01",
    tag: "bots beta",
    items: [
      "Fast Chat / Build modes (`⌘.`, `/chat`, `/build`): new desktop sessions open in fast Chat with `Auto` reasoning, planning (`TaskCreate` / `EnterPlanMode` / `ExitPlanMode`), `ShowInCanvas`, `Lsp`, `Advisor`, and read-only MCP/automations.",
      "Conversational questions stay fast (`standard` effort, no forced `UpdatePlan`) even inside Build sessions, with async git status in dynamic prompts.",
      "General-purpose domain support: motion-design videos, strategy documents, and non-code deliverables complete cleanly without false code-test verification blocks.",
      "Added the native `Automations` tool so agents can create, inspect, update, run, and delete persistent scheduled tasks.",
    ],
  },
  {
    version: "0.2.0",
    date: "2026-11-30",
    tag: "bots beta",
    items: [
      "Standalone Chorux | Bots workspace with Auto, Crew, and Agent modes, persistent bot memory, proactive watches, routines, and skills export.",
      "Zero-cost local Connectors (GitHub via gh CLI, Apple Mail, Gmail Web, X, LinkedIn, Reddit, custom sites via Chromium Vault, and Telegram) with per-bot access scopes.",
      "Bundled LobeHub and authentic brand SVG icons across Connectors, Bots model pickers, stage pills, and Settings Integrations.",
      "Full media, document, file, and folder attachments for Bots plus inline screenshot thumbnails in chat and markdown.",
      "Interactive Live Canvas Browser tab with live screencast and in-app sign-in controls, turn-aware history loading with scroll auto-load, resizable sidebar, and native macOS/Windows notifications.",
      "Bots Beta installers for Apple Silicon (M1–M5), Intel Mac, and Windows x64.",
    ],
  },
  {
    version: "0.1.1",
    date: "2026-11-28",
    tag: "beta",
    items: [
      "Fixed inline shell commands on Windows and Linux.",
      "The Windows installer smoke test now checks an inline shell command.",
    ],
  },
  {
    version: "0.1.0",
    date: "2026-11-26",
    tag: "beta",
    items: [
      "Desktop UI and Bun execution engine packaged together.",
      "Task plans, progress, and verification evidence in chat and Canvas.",
      "Ultracode routing by role, worker scopes, and isolated worktrees.",
      "Provider settings, model discovery, and reasoning levels per connection.",
      "Canvas file and document previews, terminal panel, screenshot lightbox, and checkpoint rewind.",
      "Skills with supporting files, plugins, and MCP connections.",
      "Source installation and a public website in English, Russian, and Simplified Chinese.",
    ],
  },
];

export const ROADMAP = [
  {
    state: "shipped",
    title: "The harness",
    items: [
      "Agent loop, SSE streaming, golden-seven tool dispatch",
      "Read-before-Edit with content hashes and stale-write refusal",
      "Spill-to-file for large output",
      "Three-layer compaction with a circuit breaker",
      "Shadow-git checkpoints and restore",
      "Plan mode, task tracker, teams, mailbox, skills",
      "Lazy ToolSearch schemas",
    ],
  },
  {
    state: "shipped",
    title: "Ultracode and goals",
    items: [
      "VM orchestration script with spawnAgent, runTeam, verifyDiff",
      "Pool of 16, hard cap of 1,000 workers",
      "Overlapping write scopes serialise; worktrees merge back",
      "Goal controller with an evaluator and a turn/cost bound",
      "Model routing: architect, worker, verifier, evaluator, advisor",
    ],
  },
  {
    state: "shipped",
    title: "Bots Beta, local connectors & 0.3.0 core",
    items: [
      "Native Google Gemini v1beta streaming, global provider model refresh/persistence & Free Tier quota telemetry",
      "Fast-model routing for compaction/light workers, in-memory tool pruning & live LSP diagnostics banner",
      "Standalone Chorux | Bots mode with Auto / Crew / Agent flows, memory, routines & Chrome Social Tab session sharing",
      "Zero-cost local Connectors (GitHub, Apple Mail, Chromium Vault for X / Gmail / LinkedIn / Reddit, Telegram)",
      "Unified graphite CustomSelect UI, interactive Live Canvas Browser, persisted media/video cards & in-app GitHub auto-updater",
      "Desktop installers for Apple Silicon (M1–M5), Intel Mac, and Windows x64",
    ],
  },
  {
    state: "shipped",
    title: "Chorux Glide, Chief of Staff & 0.5.0 platform",
    items: [
      "Chorux Glide (Super Computer Use): native Swift macOS AX & ScreenCaptureKit helper, smooth cursor + HUD overlay, instant EN/RU commands, Esc kill-switch, and VerifiedPlanExecutor epoch fencing",
      "Chief of Staff open-loop mining plus unified Tasks, Made, and Usage & Cost analytics boards",
      "Autonomous Bot Missions with live-evidence verification, 3-tier Mechanical/Creative/Orchestrator routing, and Spend Guardrails",
      "External CLI orchestrators (Codex, Claude Code, Antigravity), OpenCode Go preset, Context Briefs, Loop Guard, and natural adaptive replies",
      "Obsidian (Linear) & Paper Light themes, fast-LLM session naming, and Ego-Lite CDP browser backend detection",
    ],
  },
  {
    state: "next",
    title: "Workhorse roadmap · Speed, editing & skills",
    items: [
      "AST-aware speculative edits & symbol-scoped diffs so large refactors land in milliseconds without blind full-file rewrites",
      "Persistent incremental codebase symbol index for instant cross-repo navigation at near-zero context token cost",
      "Smart affected-test runner & auto-verify loop running only impacted unit specs and typechecks after each edit",
      "Interactive Skill Studio (`/create-skill` & bots skill synthesis) to record, test, and package reusable agent/bot workflows",
      "Cross-bot orchestration with trainable multi-step browser/desktop routines and expanded local connectors (Calendar, Notion, Linear, Slack)",
    ],
  },
  {
    state: "shipped",
    title: "Chorux Glide, Chief of Staff & 0.5.0 platform",
    items: [
      "Chorux Glide (Super Computer Use): native Swift macOS AX & ScreenCaptureKit helper, smooth cursor + HUD overlay, instant EN/RU commands, Esc kill-switch, and VerifiedPlanExecutor epoch fencing",
      "Chief of Staff open-loop mining plus unified Tasks, Made, and Usage & Cost analytics boards",
      "Autonomous Bot Missions with live-evidence verification, 3-tier Mechanical/Creative/Orchestrator routing, and Spend Guardrails",
      "External CLI orchestrators (Codex, Claude Code, Antigravity), OpenCode Go preset, Context Briefs, Loop Guard, and natural adaptive replies",
      "Obsidian (Linear) & Paper Light themes, fast-LLM session naming, and Ego-Lite CDP browser backend detection",
    ],
  },
  {
    state: "next",
    title: "Workhorse roadmap · Platform, security & SDK",
    items: [
      "Developer ID notarized macOS builds and Linux AppImage/DEB/RPM desktop bundles alongside hourly silent update checks",
      "Granular per-bot and per-connector OS sandboxing (Seatbelt, Landlock, AppContainer)",
      "Encrypted portable snapshots for bots, routines, skills, and Vault sessions across machines",
      "Open Connector SDK and visual plugin API for community integrations and custom Canvas panels",
    ],
  },
  {
    state: "never",
    title: "Deliberately not building",
    items: [
      "Mandatory cloud subscriptions or hosted agent seats — local-first, zero SaaS tax",
      "A cloud relay for private credentials. Tokens and Browser Vault sessions stay on your device",
      "Telemetry, usage tracking, or dark-pattern engagement loops",
      "Adapters for every third-party CLI harness. Our engine owns context, safety, and verification",
      "Split panes and a Chromium per worktree. One clean live Canvas is the design",
    ],
  },
];
