# Changelog

Download installers and find checksums on [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases).

## 0.6.1

### Visible Reports Fix in Summary/Casual & Dot Views + Markdown Preview Polish
- **Fixed disappearing reports swallowed into `"Thinking"` (`chat-grouping.ts`, `Chat.tsx`, `BotsShell.tsx`)**: standalone assistant messages (`dot_voice_note`, `dot_call_summary`, `proactive_update`, `proactive_intro`, `worker_routine_report`, `routine_attention`, `approval-decision`, `compact-summary`, `orchestration`), hidden background `user` triggers, and completed terminal replies (no `tool_call` parts) now always flush as separate visible messages instead of being demoted into a collapsed `"Note"` inside `CasualActivityGroup` or hidden inside `progressNotes`.
- **Attachment-only replies visible in Summary mode**: assistant messages containing screenshots or files without text (e.g. `GlideSendScreenshot`) are no longer dropped in compact transcript view.
- **Clean collapsed report previews in Dot & Bots**: stripped inline markdown (`**bold**`, `__bold__`, `` `code` ``) from `.bot-archived-report-text` so collapsed autonomous reports no longer show literal `**` markers.
- **Added unit tests**: `apps/desktop/test/chat-grouping.test.ts` covers standalone voice/call reports, hidden background triggers, pre-tool narration folding, and attachment-only replies.

## 0.6.0

### Dot Orchestrator, Unified Live Voice & MacBook Notch Dynamic Island, Glide v5 & First-Run Onboarding
- **Dot — Always-On Personal Orchestrator (`BotsShell`, `DotActivityDrawer`, `WorkspaceModeSwitcher`)**: switch seamlessly between `Chorux`, `Bots`, and a single continuous `Dot` conversation that orchestrates all specialist bots, handles tasks directly, controls model spend, syncs two-way with Telegram, renders Folder Pack rich attachments (tables, charts, PDFs, media, archives), and keeps an uncluttered stage with an on-demand **Activity** drawer (live background works, schedules, budget).
- **Unified Live Voice & MacBook Notch Dynamic Island (`DotCallBar`, `CallPill.swift`, `dot-voice.ts`)**: call **Dot**, **Chorux Harness**, or **any specialist Bot** via **Gemini Live**, **OpenAI Realtime**, or optional **Local Live Voice Pack** with selectable voices, barge-in interruption, and proactive greeting/hangup. Features a molten Apple Liquid Glass wave capsule floating cleanly over every chat pane (zero layout shift), plus a native macOS **MacBook Notch Dynamic Island** that fuses into hardware notches, surfaces live Glide and multi-bot background status, calls out aloud on blockers or finished muted-walkaway missions, and lets you resolve tool **Approvals** (`ResolveApproval`) and **Questions** (`AnswerAgentQuestion`) by voice.
- **Chorux Glide v5 — 120-Step Autonomous Screen Missions (`glide-goal-agent.ts`, `chorux-ax-helper`)**: native Swift `chorux-ax-helper` is now bundled inside both Apple Silicon and Intel macOS DMGs. Adds reliable Unicode `paste` input, content-first Accessibility search (so tabs/bookmarks never drown out Gmail or search results), automatic desktop app activation (Telegram, Chrome, Mail), `GlideSendScreenshot` real image drops, Dock filtering, anti-loop guards, up to **120-step** autonomous missions, and deep workspace handoff (`ReadSessionContext`, `NavigateChoruxUI`, `RunChoruxTask`, `SendToDot`).
- **First-Run Provider Onboarding Modal (`WelcomeSetupModal`)**: guides brand-new users in one screen to connect **Google Gemini** (fast models + unlocks Gemini Live & Glide), **OpenCode / OpenCode Go** (all frontier models under one key + 1-click local import), **ChatGPT Plus/Pro OAuth**, **Anthropic Claude**, **OpenAI**, **OpenRouter**, or local **Ollama**.
- **Flagship UI Polish & Inline Header Telemetry**: folds running status and clickable token/cost telemetry (`LiveUsageBadge`) directly into `.chat-head` (removing the extra secondary "Preparing context" bar), applies consistent beveled pills and rounded icon surfaces across both dark themes and **Paper Light**, updates the GitHub Release auto-updater button inline in the sidebar, and improves CI E2E reliability.

## 0.5.1

### Unified Work & Code Deliverables, Verified Cyrillic PDF/Charts & Reliability
- **Unified Single-Session Work + Code + Mixed Routing (`classifyTurnOutcome`)**: classifies each request (`work`, `code`, `mixed`, `chat`, or `readOnlyReview`) across Russian and English prompts, attached data files, and prior session deliverables inside one continuous conversation without manual mode toggles or context resets; differentiates code-only requests from deliverable generation and enforces read-only containment without expanding `session.meta.permissions`.
- **`Deliverable` Tool & Strict Verification Gate (`inspect_table`, `write_table`, `render_chart`, `render_pdf`)**: reads CSV/TSV/OOXML XLSX tables programmatically with unit/missing/duplicate/zero-denominator safeguards, renders PNG/SVG charts and versioned (`v1`, `v2`, ...) PDFs inside session-scoped deliverables directories (`~/.chorux/deliverables/<sessionId>/vN/`), re-opens written tables to verify row counts and expected totals, checks embedded Cyrillic fonts, Unicode extraction, non-blank rendering, and border/margin bounds across every PDF page, retries once on recoverable failures before blocking with a concrete reason, quarantines CSV/TSV/PDF contents as untrusted data, and terminates child process groups cleanly on cancellation.
- **Desktop Deliverable Cards & Persistence**: streams live `deliverable.ready` cards into chat with inline PNG/PDF previews, format/version/verification badges, summaries, source attribution, file paths, **Open**, and **Reveal in folder** buttons — persisted across server and app restarts via SQLite + `/api/sessions/:sessionId/deliverables`.
- **Bot Coordination & Automation Recovery**: recovers interrupted bot delegations and mid-run automations cleanly after server restarts (`recoverInterruptedDelegations`), prevents concurrent shared-session cron races via `activePins`, and hardens compaction and bot run limits.

## 0.5.0

### Chorux Glide, Chief of Staff, Workspace Boards, Bot Missions, Multi-Model Routing & Natural Replies
- **Chorux Glide (`SuperComputer`, native macOS AX + Smooth Cursor & HUD Overlay)**: adds `SuperComputer` backed by the native Swift macOS Accessibility & ScreenCaptureKit helper (`chorux-ax-helper`, incorporating MIT-licensed Freefall modules), smooth ease-in-out cursor & floating HUD overlay (`drive`, `guide`, `background`, `dry-run`), zero-LLM instant EN/RU command matching, configurable Decision Model backend (`Settings → Chorux Glide`), Esc kill-switch, strict privacy exclusions (1Password, Bitwarden, KeePassXC, Keychain Access, Passwords, Terminal/iTerm2/Warp/Ghostty, SecurityAgent), `VerifiedPlanExecutor` DAG validation with epoch fencing & F01–F12 fault hardening, and `DesktopControl` upgrades (`set_ax_value`, window-relative clicks, up to 15 batched steps, per-app FIFO locks).
- **Chief of Staff (`ChiefOfStaffBoard` + `/api/chief/*`)**: mines open loops across recent conversations using EN/RU heuristics and LLM synthesis alongside approvals, questions, bot findings, and paused runs; organizes them into `Needs you`, `Being handled`, `Snoozed`, `Done`, and `Alerts` queues with 1-click bot delegation, feedback learning, and daily briefs.
- **Workspace Boards — Tasks, Made & Usage Analytics (`TasksBoard`, `MadeBoard`, `UsageBoard`)**: adds a unified Kanban/list **Tasks** board across Chief open loops, agent tasks, and alerts; a searchable **Made** gallery of created files, briefs, and reports; and interactive 7/14/30/90-day **Usage & Cost** analytics with CSV export (`/api/analytics/export.csv`).
- **Autonomous Bot Missions & Hardened Scheduler (`missions.ts`, `automations.ts`)**: adds persistent `monitor` and `goal` mission cycles with checkpoints, seen-item deduplication, source rotation, live-evidence verification before `DONE`/`QUIET`, reversible feedback (`more`/`less`), manual browser handoff + `Continue` resume, concurrency locks, exponential offline retry backoff, 60-minute error-streak circuit breakers, and `35k` context compaction/rotation.
- **Bot Multi-Model Tier Routing & Background Spend Guardrails (`bot-routing.ts`, `spend-guard.ts`, `Settings → Routing`)**: routes every bot turn automatically across **Mechanical** (browser/clicks/pulses), **Creative** (writing/research), and **Orchestrator** (Chief strategy/audits) tiers with `Balanced (Auto)`, `Economy`, `Quality`, `Single model`, and `Custom` modes, EN/RU fuzzy model matching, daily USD/token limits, per-run caps, `Bots only` vs `All sessions` scope, auto-downgrade/warn/pause actions, and Bot Economy Mode.
- **External CLI Orchestrators & Updated Model Catalog (`Orchestrator.tsx`, `director-models.ts`, `presets.ts`)**: detects locally installed **Codex**, **Claude Code**, and **Antigravity (`agy`)** CLIs with live model discovery; adds the **OpenCode Go** preset (`deepseek-v4.1-flash`, `deepseek-v4-pro`, `glm-5.3`, `claude-haiku-5-5`, `gpt-6-luna`, `kimi-k3`, `qwen3.8-max`) and expands the zero-key **OpenCode Zen** free-tier catalog.
- **Engine Intelligence, Natural Adaptive Replies & Browser Upgrades**: adds pre-indexed subagent **Context Briefs** (`context-brief.ts`), oscillating **Loop Guard** (`loop-guard.ts`), **natural outcome-first final replies** (eliminating rigid multi-section templates and empty "nothing needed" blocks in favor of adaptive plain-language updates with clickable links and concise check summaries), raised bot/routine working context ceilings (`90k` / `60k`), 30-day persistent browser cookie upgrades, `6k` default snapshot caps, and optional **Ego-Lite CDP** backend detection (`/api/browser/backends`).
- **Desktop UI & Polish**: adds **Obsidian (Linear)** and **Paper Light** themes, fast-LLM automatic session naming, redesigned `CreateBot` with unique name suggestions, smooth chat/bot auto-scroll fixes during active turns, and unified Bots sidebar action controls.

## 0.4.0

### Credential Vault & 2FA TOTP, Watchers & Proactive Inbox, Laptop Power Mode, Teach-a-Task & Direct Bot Delete
- **Encrypted Credential Vault & Live 2FA TOTP (`Settings → Credential Vault`)**: stores login credentials and Base32 TOTP authenticator secrets in OS Keychain / AES-256-GCM storage with domain-matching rules and zero-leak Browser actions (`list_credentials`, `fill_credential`), so bots can sign in to accounts without exposing passwords in prompts or tool logs.
- **24/7 Watchers & Proactive Inbox (`Settings → Watchers & Inbox` + `Watchers` tool)**: monitors public web page diffs (`url_change`), RSS/Atom feeds (`rss_feed`), GitHub repo events (`github_repo`), and incoming webhooks, raising alerts into `/api/inbox` and optionally triggering assigned bots automatically.
- **Laptop Power Modes, Wake Catch-Up & macOS Daemon (`Settings → Power & Daemon`)**: adds `Performance`, `Balanced`, and `Eco` battery modes, macOS Low Power Mode & battery-threshold auto-pausing, sleep/wake catch-up history, `Keep running when window closes`, and 1-click macOS LaunchAgent daemon installation (`com.chorux.daemon`).
- **Teach-a-Task Browser Recording (`Live Browser → Teach`)**: records interactive clicks, navigation, and masked typing directly from the built-in browser (`POST /api/sessions/:sessionId/browser/recording/*`) and compiles workflows into reusable `.chorux/skills/<slug>/SKILL.md` skills.
- **Direct Bot Deletion UX & Harness Ergonomics**: added hover delete + inline confirmation buttons right on every bot card in the Bots sidebar roster and workspace header bar (alongside Details), enriched subshell `PATH` (`~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), broadened direct check commands (`bun x`/`npx`/`pnpm exec`), and added CLI `--effort` / `--mode` flags.

## 0.3.1

### In-App Auto-Updater, Instant Symbol Index, Ecosystem Import, Skill Studio & Cost-Quality Mixer
- **In-App GitHub Auto-Updater**: added hourly background release checks (`GET /api/update/status`, `POST /api/update/check`, `POST /api/update/install`) with SHA-256 verification against `SHA256SUMS`, streaming download progress, atomic `.dmg` app swap & quarantine cleanup on macOS, detached `.exe` launch on Windows, Settings controls (`Settings → General → App updates`), and a sidebar `Update vX.Y.Z` indicator.
- **Instant Symbol Index (`FindSymbol`)**: added worker-backed `FindSymbol` (`core: true`, available in both `Chat` and `Build` modes) and `GET /api/sessions/:sessionId/symbols` with ranked TS/JS, Python, Rust, and Go declarations plus a 5s `git ls-files` cache.
- **Targeted Affected-Test Verification**: added `findAffectedTests` mapping changed source files to matching `*.test.*` / `*.spec.*` / `test_*.py` suites, wired into `/verify` and `GET /api/sessions/:sessionId/affected-tests`.
- **1-Click Claude Code / Cursor Ecosystem Import**: scans `CLAUDE.md`, `.cursorrules`, `.cursor/rules/*.mdc`, Cursor/Claude skills, and MCP configs (`~/.claude.json`, `~/.cursor/mcp.json`, `.mcp.json`) and imports them idempotently from `Settings → General → Migration & Skill Studio`.
- **Skill Studio & Cost-Quality Mixer Presets**: added `/create-skill`, `POST /skills/draft-from-session`, `POST /skills/save`, and `SkillStudioModal` (`⌘K → Save session as Skill`), plus **Balanced**, **Speed / Economy**, and **Max Quality** routing presets in `Settings → Role routing`.
- **Settings & Transcript Polish**: added `content-visibility: auto` optimization for long session transcripts and fixed React hook ordering inside `Settings.tsx`.

## 0.3.0

### Native Google Gemini, Global Model Refresh, Core Engine Speed, Bots Reliability & Desktop Polish
- **Native Google Gemini & Live Model Discovery**: switched the `google` preset to the native Gemini API (`/v1beta`, `gemini-4-hydrogen` default), fixed Google AI Studio model catalog fetching across OpenAI-compat and native modes (`/v1beta/models?pageSize=1000` with chat-model filtering and smart version sorting), fixed provider model refresh persistence across all connections (`POST /api/settings/providers/:providerId/models`), and surfaced real API errors instead of hiding behind hardcoded preset fallbacks.
- **Google Quota & Rate-Limit Telemetry**: added per-provider request counts (`usage_accounts.requests` / `usageByAccountDetailed`), Google 429 JSON error parsing (`RetryInfo.retryDelay` and `QuotaFailure.violations`), daily Free Tier `00:00 America/Los_Angeles` reset countdowns, and a direct **AI Studio usage ↗** link inside the Context Window popover.
- **Core Engine Speed & Smart Routing**: added in-memory stale tool-result pruning (`pruneStaleToolResults`) before LLM requests to keep long sessions lean without mutating stored history, and routed background compaction and lightweight subagents (`explore`, `research`, `summary`, `search`, `triage`) to fast flash-tier models (`fastProviderForSession`).
- **IDE-Grade Chat UX & Live Workspace Diagnostics**: added live LSP workspace diagnostics (`GET /api/sessions/:sessionId/diagnostics`) with a one-click **Fix errors** banner above the composer, collapsible read/explore tool clusters (`ReadExploreCluster`), inline `+N / -M` diff stats and two-step revert confirmation (`Confirm revert`) on checkpoints, plus persisted media attachments (`attachmentsDir/read-media/`), inline `<video>` players, and clean `ImageOff`/`Film` missing-file cards.
- **Custom Graphite Dropdowns & Composer Polish**: replaced all 26 native `<select>` elements across Settings, Bots, Swarm, Connectors, and the model switcher with a unified portal-based `<CustomSelect>` (keyboard navigation, auto-flip, portal outside-click protection so switching providers keeps the model list open), redesigned rounded `24px` composer bar, and fixed Context Window popover button/account stacking.
- **Bots, Browser Sessions & Sidebar Ergonomics**: added Chrome Social Tab live session sharing (`ShareBrowserSession` + automatic inheritance across delegated bots), fixed headless Chromium `SingletonLock` / `"The browser closed."` errors, eliminated duplicate proactive autopilot chatter via visible-chat fingerprinting, mirrored worker activity inside bot feeds and scheduled manager reports, and added drag-to-reorder sidebar projects with borderless pinned threads.
- **Hardening, Security & Stability**: normalized OS/tool security checks (SSR-safe `ReadTool` containment, Keychain & OAuth token hardening), unified FTS5 search & VAD voice guardrails, improved ChatGPT auth error handling and Ultracode / Chat mode routing.

## 0.2.7

### ChatGPT Sign-In Fix
- Fixed ChatGPT sign-in on macOS when the OAuth session exceeded the command length accepted by the Keychain CLI by storing sessions atomically in an owner-only file while keeping Keychain compatibility.
- Added clear diagnostics for malformed authentication responses and allowed replacing damaged OAuth records cleanly.

## 0.2.6

### Bot Timeline Polish, Telegram Bubble Clustering & Taste-System UI Refactor
- Added unified inline execution timelines (`BotActivityTimeline` + `BotTurnActivityCard`) inside both direct Bot conversations (`BotsShell`) and Group Chats (`BotGroupRoom`): fixed hidden `tool_results` turn grouping so every tool call, parameter object, full deferred output, error, diff, and live streaming `tool.start`/`tool.end` step appears cleanly between user prompts and bot answers (`[✓] Actions X/Y >`).
- Added expandable subagent & `#W` delegation tracking (`Launched N subagents · [M done] · duration >`), persisted `workerSessionId`, `durationMs`, and `toolCount` on `bot_works`, and added `GET /api/bots/sessions/:sessionId/trace` + `WorkerTraceInspector` so every subagent, `#W` work, group speaker turn, and `[PASS]` skip (`[-] Skipped` card) can be expanded to inspect every internal tool call and output.
- Added Telegram-style consecutive message clustering (`solo` / `first` / `middle` / `last` asymmetric radii, tight stacked spacing, grouped inline timestamps, high-contrast amber/graphite bubbles, top avatar/group switcher strip `BotTopAvatarStrip`, and collapsible multi-agent group round headers).
- Completed a full UI design-system refactor (`Leonxlnx/taste-skill`) across Chorux Desktop and Bots: unified spacing/radius/motion tokens in `styles.css`, eliminated all violet/lavender accents in favor of sapphire-cobalt and warm copper-amber palettes (`#4c8ef7` / `#e47d29`, safe HSL hue range outside `228°–336°`, `Amber` theme preset replacing `Lavender`), flattened 3-level nested subagent/inspector borders into hairline rails, lifted readable contrast & micro-text floors, restored keyboard `:focus-visible` outlines, and centered the Group Chat empty stage layout.

## 0.2.5

### DS-Bot Team Orchestration, Multi-Bot Group Chats, Structured Memory & Two-Way Telegram Bridge
- Integrated the core Apache-2.0 multi-bot architecture from [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot) (`@chorux/bots` + `THIRD_PARTY_NOTICES.md`) natively into Chorux: added the **Chief** coordinator role (`CreateBot`, `UpdateBot`, `StopBot`, `ListBots`, `ListBotModels`, plus 1-click `+ Chief` button for existing setups), SQLite Call & Return delegation ledger (`#W` work refs with `DelegateWork`, `AskBack`, `AnswerWork`, `CancelWork`, `NoteBot`, directed wait-cycle prevention, and `request_id` idempotency).
- Added real **Group Chats** (`Team Room` starter + `+ New group`, `Admin triages` vs `Everyone replies` routing, `@Name` / `@all` / `@все` autocomplete & highlight, `[PASS]` silent skipping, pinned notice, shared workspace folder, shared interactive Todos via `GroupTodo` and Inspector, and real-time multi-speaker thread UI).
- Added disk-backed **Structured Markdown Memory** (`BotRemember`, `BotForget`, `BotRecall`, per-bot `MEMORY.md` + `[[topics]]`, group memory, shared `team` memory, BM25 recall, API-key/secret write guard, 14-day re-add guard, and a live Memory inspector tab), full session & tool archive lookup (`ReadOwnChat`, `ReadGroupChat`), and a two-way **Telegram Long-Poll Bridge** (`Bots → Accounts → Telegram`) to message any Bot or Group from Telegram with HTML formatting and chunking.

## 0.2.4

### True 24/7 Agents, Zero-Token Idle Waiting & Live Token/Cost Telemetry
- Removed artificial step ceilings for long-running 24/7 agents and bots: unbounded runs in `QueryEngine` extend past 500 steps unless explicit `maxTurns`, `tokenBudget`/`costBudget`, loop guards (`repeatStreak >= 4`), or operator abort intervene; lifted fixed `24`/`40` step limits on Bot Agent runs and scheduled routines; and added `/loop ... --forever` (`15s`–`24h`, restart-safe `deadline: null`).
- Added the built-in zero-token `Wait` tool for autonomous sleeping (`seconds`), file creation/modification watching (`file_path`, `watch_change`), HTTP/HTTPS readiness and page-change polling (`url`), and local shell condition checks (`check_command`, `poll_seconds`) at 0 LLM tokens, showing calm `Waiting (0 tokens)` status and waking immediately on operator steering.
- Added live `run.usage` streaming telemetry and expanded `estimateModelCost` coverage across DeepSeek (`deepseek-chat`, `deepseek-reasoner`, `deepseek-r1`, `deepseek-v3*`, `deepseek-v4*`), Moonshot/Kimi (`kimi-k2*`, `moonshot-v1*`), Anthropic Claude (`3.5`–`5`), OpenAI (`gpt-4o`, `gpt-4.1`, `gpt-5`, `o1`/`o3`/`o4`), Gemini (`2.5`–`3`), Qwen, and GLM (including cloud OpenAI-compatible providers), with clickable live token & cost breakdown pills (`tokensIn`, `cachedTokens`, `tokensOut`, `lastTurn`, `$costUsd`, and thread total) in both Chat and Bots UIs.

## 0.2.3

### Bots Completion Fix, Kimi / OpenAI Schema Compatibility & Workspace File Creation
- Fixed Bots research failing with `Worker stopped: max_turns` after deep searches: added `finalizeOnBudget` warning + tool-free final wrap-up synthesis in `QueryEngine`, raised research worker budgets (`24` turns; `16` for team runs), and added `extractWorkerSummary` fallback extraction so gathered URLs and evidence are never lost on step boundaries.
- Fixed HTTP `400: tools.function.parameters.type is required and must be "object"` on Kimi / Moonshot and strict OpenAI-compatible endpoints by normalizing all top-level `oneOf`/`anyOf` discriminated-union tool schemas (`Browser`, `Automations`, `FileOps`, `DesktopControl`, `MacAutomation`, `Clipboard`, `Lsp`, `Connector`) into flat `{ type: "object", properties, required }` JSON schemas.
- Added New File and New Folder creation directly inside the Files browser (`FilesPanel` header buttons + per-folder `+` actions) backed by `POST /api/sessions/:sessionId/files/mkdir` and conflict-safe `createOnly` file writes.

## 0.2.2

### Overnight Resilience, Bots Stability & Restart Recovery
- Fixed zero-retry `TimeoutError` handling and classified socket/network drops (`ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `UND_ERR_*`, premature closes) so provider disruptions wait and recover cleanly instead of dropping tasks.
- Added patient rate-limit reset waits (up to 15 min per step, 4 hours total wait budget), per-chunk stream inactivity timeouts (`idleTimeoutMs` without aborting active slow generations), and emergency HTTP 400 context-overflow compaction retries.
- Fixed Bots research/team instability: raised worker (`10m`) and swarm (`25m`) deadlines, pre-activated explicit `allowedTools`, blocked `<｜DSML｜>` hallucination markup when `tools: []`, scrubbed raw `<｜DSML｜` turns from bot history, and added transient retries to `BotWatchRunner` and Goal's LLM evaluator.
- Added restart survival and sidecar supervision: Tauri now sends graceful `SIGTERM` before `SIGKILL` and respawns unexpected server exits; Chorux and Bots persist active runs (`engine`, `bot`, `swarm`, `goal`, `/loop`) in SQLite and resume them automatically on boot with crash-loop protection.

## 0.2.1

### Universal Agent & Fast Chat / Build
- Made **Chat** the fast default mode for new interactive sessions (using low-latency `Auto` reasoning without inheriting heavy `Build` settings), with `⌘.` / `/chat` / `/build` switching and automatic escalation on build/render/save/automate requests.
- Enabled session-local planning (`TaskCreate`, `TaskUpdate`, `EnterPlanMode`, `ExitPlanMode`), `ShowInCanvas`, `Lsp`, `Advisor`, read-only `Automations` (`list`/`get`), and read-only MCP tools in Chat while blocking workspace mutations and write MCP calls.
- Sped up pure questions even inside `Build` sessions (`isQuestionPrompt` resolves `auto` effort to `standard` and skips `UpdatePlan` ceremony), and made dynamic prompt git status loading asynchronous.
- Extended intent detection, evidence checks (`isNonCodeArtifact`), and post-run suggestions across non-code deliverables (motion-design videos, marketing strategies, spreadsheets, docs) so media and documents complete without false test-verification blocks.
- Added the native `Automations` tool so agents can inspect, create, update, pause/enable, run, and delete persistent scheduled automations directly.

## 0.2.0

### Bots Beta
- Added the standalone **Chorux | Bots** workspace with `Auto`, `Crew`, and `Agent` modes, per-bot persistent memory (`MEMORY.md`), proactive web/source watches, routines, skill exports, and a horizontally resizable sidebar.
- Added zero-cost local Connectors (GitHub via local `gh` CLI, Apple Mail via Mail.app, Gmail Web / X / LinkedIn / Reddit / custom sites via local Chromium Vault, and Telegram via `@BotFather`) with per-bot vault permissions.
- Bundled authentic LobeHub and brand SVG icons across Connectors, Bots model pickers, stage access pills, and Settings Integrations.
- Added full media, document, file, and folder attachments for Bots (drag & drop, paste, file/folder picker) and inline screenshot thumbnails in chat and markdown.
- Added the interactive built-in Live Canvas Browser (live CDP screencast with direct click, type, and scroll support for in-app sign-ins).
- Upgraded transcript pagination to load multiple visible conversation turns across dense tool/thinking runs, with automatic loading on scroll up.
- Added native macOS and Windows desktop notifications displaying the real Chorux app icon.
- Added Bots Beta builds for macOS Apple Silicon (M1–M5 `aarch64`), macOS Intel (`x86_64`), and Windows (`x64`).

## 0.1.1

- Fixed inline shell commands on Windows and Linux.
- Added an inline shell check to the Windows installer smoke test.
- Build the desktop UI before running the browser tests in CI.

## 0.1.0

- Added the Canvas home, file and document previews, screenshot lightbox, and a terminal panel in the desktop workspace.
- Added task-plan progress, checkpoints and rewind, context inspection, and improved provider error reporting.
- Added editor and repository tools, configurable MCP hooks, and expanded model routing and independent verification.
- Packaged the desktop UI and execution engine together. Windows x64 uses NSIS. macOS builds cover Apple Silicon and Intel.
