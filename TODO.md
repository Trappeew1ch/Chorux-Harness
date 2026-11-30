# Chorux — TODO / roadmap

> §0 is the order of attack; §1–§13 hold the details. §4–§11 come out of the
> Orca (orca.dev) teardown — each one says what we take and what we skip, so
> nothing gets copied wholesale. §14 is the list of things we deliberately do
> **not** build. §15 tracks UI references worth borrowing from.

## 0. Order of attack

Ranked by value ÷ effort for *our* product (our own engine, our own swarm, one
canvas — not a fleet manager):

1. [x] **§5 Casual transcript mode** — done + visual QA (SHIP).
2. [x] **§4 Line-anchored diff comments → one prompt** — v1 done + end-to-end QA; persistence/re-anchoring is the follow-up.
3. [x] **§6 Usage & account pool** — reset countdowns, 80% chip, account hot-swap done.
4. [x] **§7 Automations** — v1 done (schedule, precheck, reuse-session, missed-run grace); webhooks next.
5. [x] **§8 Agent persona files** — core done (injection + /memory); tidy-up + templates next.
6. [x] **§9 Plugins, tier one** — themes + declarative commands only; no code execution in v1.
7. [x] **§10 Worktree UX** — base ref, shared dirs, worker checkpoints.
8. [x] **§11 Skill packs** — curated, opt-in, with the hybrid-stub guide pattern.
9. [x] **§12 Provider reliability** — fallback chain, Responses API, quota headers and stall watchdog done.
10. [x] **§13 Security & release** — sandbox, MCP/OAuth, Keychain, OSS hygiene and signed-build pipeline done; public notarization needs maintainer credentials.

## 1. Orchestrator model routing (architect → workers)

**Goal:** a strong "architect" model plans and assigns work, while cheaper/faster models execute. Every role can use a different provider/model.

- [x] Settings: `architect`, `worker`, `verifier`, `evaluator`, `advisor` model slots (Settings → Routing + `/api/routes`).
- [x] Slash command `/route` (set/clear/show) with no modal.
- [x] `ultracode` uses the architect model to generate the orchestration script and assigns workers/verifier to their slots.
- [x] `Task` subagents inherit the worker model unless an explicit override is passed.
- [x] Goal evaluator uses the evaluator slot, falling back to the session model.
- [x] Fallback rules: unconfigured slots fall back to the session/default provider; the run never dies.
- [x] UI shows which model each swarm worker used (worker rows + swarm board).
- [x] Acceptance test: strong architect + fast worker configured → swarm `worker` events carry the fast model end-to-end.

## 2. Advisor ("big brother") command and tool — done

- [x] Settings: advisor provider/model via the routing slot (output capped at 2048 tokens, context bounded).
- [x] Chat command `/advisor <question>` renders a normal answer in the conversation.
- [x] Model-callable `Advisor` tool available during a run (deferred/loadable through ToolSearch).
- [x] Context policy: question + attached snippets + a 3-message tail, never the full transcript.
- [x] Unconfigured advisor falls back to the session model; the command always responds.
- [x] The advisor call shows as a semantic tool row; it never blocks the main loop.
- [x] `/help` and the command palette list `/advisor` automatically.
- [x] Acceptance: e2e "routing, advisor and usage" covers `/route`, `/usage`, `/advisor`.

## 3. Customization and provider insight

- [x] Customizable agent presentation: name, avatar, accent color (graphite stays the default).
- [x] Usage panels beyond `/usage` → moved to §6.
- [x] Provider health and fallback chain → moved to §12.
- [x] Curated, strictly reviewed skill packs behind an opt-in install flow → moved to §11.
- [~] Public open-source release: repo hygiene, contribution guide, security policy, deterministic fixtures, signed builds → moved to §13.

## 4. Review loop: line-anchored diff comments (from Orca "Annotate AI Diff")

**Goal:** review the agent's diff the way a senior engineer would — leave notes on
exact lines, then hand the whole batch back as one prompt. Orca's own lesson
applies: sending comments one at a time makes the agent swing back and forth.

- [x] Diffs tab: click a line's `+` gutter → markdown note pinned to `file:line` (Shift-click extends the range inside the file).
- [x] "Send to agent" composes **one** user message: per-note quote + `path:line` + comment; target = the revising session.
- [x] Resolve (✕) collapses a note; notes clear after the batch is sent.
- [x] Acceptance (manual, mock server): two-line note flow end-to-end — note → send → batched message appears in the transcript.
- [x] Notes persist across refresh and re-anchor by content hash when the diff shifts.
- [x] Keyboard: `c` on a line adds a note; `n/p` jump hunks.

## 5. Transcript display: Detailed / Casual (user request) — done

**Goal:** our Claude-Code-style transcript is a feature; casual users should be
able to shrink it to near-nothing without losing trust.

- [x] Settings → Interface: "Tool transcript" = Detailed | Casual, stored in ui prefs, default Detailed.
- [x] Casual mode renders one quiet chip per tool call — `command run`, `read`, `edited`, `searched`, `task` + subject; click expands into the full Detailed row.
- [x] Thinking stays one collapsed line; work bursts keep their `N actions · N files · +A/−D` summary.
- [x] Casual never hides: questions, approvals, errors, and the final assistant text.
- [x] The same switch lives in the chat header (eye icon) so it's one click, not a Settings trip.
- [x] Visual QA pass (review model): SHIP — chips quiet, expandable, low noise.

## 6. Usage & accounts (from Orca "Usage & Accounts") — core done

- [x] Reset countdown under each plan ring ("resets in 2h 48m") — plan anchors persist with the limits and roll forward.
- [x] 80% warning chip next to the rings; rings already tint amber → red.
- [x] Multi-account pool: enabled providers listed in the context popover; click to hot-swap the default account — running sessions keep their model, new sessions use the new one.
- [x] Provider rate-limit headers (when present) feed the same panel; our 429 retries in `packages/llm` already keep runs alive.
- [x] Per-account usage split (today usage is aggregated across accounts).

## 7. Automations (from Orca, built on our existing workflows) — v1 done

**Goal:** `/api/workflows` already stores named orchestration scripts with no UI.
Turn them into scheduled, triggerable runs.

- [x] Settings → Automations: name, prompt, folder, schedule (presets hourly/daily/weekdays/weekly + cron), time, enabled, last outcome, Run now / Pause / Edit / Delete.
- [x] Scheduler ticks every 30 s; missed runs beyond a 30-min grace are recorded as `skipped` so a sleeping Mac doesn't fire a burst.
- [x] Precheck probe: a cheap shell command; non-zero exit skips the run and spends zero tokens.
- [x] `reuseSession`: an automation keeps one long-lived pinned session and forks when the context passes 150K.
- [x] Per-automation model/effort only (effort wired; model stored and round-tripped, routing is a v2).
- [x] Runs land in a normal titled session (`automation: <name>`) you can open.
- [x] Unit + e2e: 25 runner/cron/shouldRun tests + a 4-test e2e (validation, precheck skip, successful run with pinned session, patch/delete).
- [x] Webhook trigger with a signing secret as the universal "any tool can start this".
- [x] Model routing per automation (create-with-model).

## 8. Agent persona: AGENT.md + MEMORY.md (from Orca bots) — core done

**Goal:** agent identity and memory as plain markdown in the workspace —
portable, diffable, user-editable; no DB-only state.

- [x] `<cwd>/AGENT.md` (persona, tone, standing rules — injected after `AGENTS.md`) and `<cwd>/MEMORY.md` (facts the agent writes between runs, one bullet per line).
- [x] `/memory` lists, `/memory add <fact>` appends, `/memory clear` resets; both files capped (8 KB into the prompt, 2,000 lines on disk).
- [x] Settings → Persona: edit both files in place (needs a small file-edit route).
- [x] Nightly tool-less tidy-up consolidates `MEMORY.md` (retires the old AutoDream gap item).
- [x] Report-then-act default for scheduled/read-only jobs; enforced-vs-told split documented in the file itself.
- [x] Starter templates (the Orca 24 cut down to the 10 that fit us).

## 9. Plugins, tier one (from Orca's trust ladder, cut down)

**Goal:** extensions without a security incident. Take the ladder, skip the
worker process.

- [x] `.chorux/plugin.json` manifest v1: `id`, `version`, `engines.chorux`, `contributes` limited to `theme` (CSS-variable token JSON), `commands` (declarative prompt templates / tool allow-lists), `skills` (folder).
- [x] Install from a folder or a git URL → a review screen showing exactly what it contributes → enable. Data-tier items install in one click.
- [x] Publisher derived from the repo owner (Go-module style); `chorux` / `official` reserved.
- [x] Catalog = JSON pinned to a commit SHA + content hash; refuse to install bytes that differ from the listing.
- [x] Update re-prompts **only** when capabilities are added or the trust tier rises — otherwise silent (Orca's exact rule, kept verbatim).
- [x] Out of scope for v1: sandboxed panels and any code-executing worker tier.
- [x] Acceptance: a theme plugin restyles the app live; a command plugin adds a palette entry; both uninstall cleanly with zero leftovers.

## 10. Worktree UX (from Orca workspaces, scaled down)

- [x] Base ref per project (default `origin/main`) + start-from picker for ultracode isolation worktrees.
- [x] Missing-deps trio: `chorux.yaml` `sharedDirectories` (symlink, APFS clone where possible), `.worktreeinclude` (copy — `.env`, `.vscode/settings.json`), and a per-project setup hook (`pnpm install`) run on create.
- [x] Worker checkpoints: after each swarm worker, a free-text status card (todo / in-review / done) plus an unread dot on the Agents tab — the progress channel between humans and the swarm.
- [x] Background worktree creation with a sidebar progress row instead of a blocking dialog.
- [x] Keep our existing scope locks + merge; add the merge-conflict resolution UI (old gap, still open).

## 11. Skill packs, curated (kept from §3, expanded)

- [x] A pack = 2–6 skills + one starter persona file, reviewed before listing, installed only on explicit opt-in.
- [x] Hybrid-stub pattern: published skills are thin stubs; the real, **version-matched** guide loads from the app itself (`/skill guide <topic>`), so agent docs never drift from the engine.
- [x] Share a skill or a pack via an unlisted, revocable link; the recipient reviews the exact version before installing.

## 12. Provider reliability

- [x] Provider health and fallback chain (primary → secondary → offline demo) with a visible degradation notice in the chat header.
- [x] OpenAI Responses API support for models that require it (old gap).
- [x] Surface retry activity: a quiet "waiting for provider · retry N/M" line appears in the transcript when 429/5xx backoff starts, auto-cleared on the next token. `onRetry` flows provider → engine → SSE.
- [x] Rate-limit headers → §6 usage panel whenever a provider sends them.
- [x] Engine stall watchdog: if a running session produces no events for N minutes, surface a visible "stalled" line instead of silence (defense in depth on top of the 20s git ceiling).

## 13. Security & release

- [x] OS-level Bash sandbox (Seatbelt / Landlock+bubblewrap / AppContainer) — risky commands still require explicit approval.
- [x] Concrete MCP client + OAuth feeding the lazy `ToolSearch` stubs.
- [x] Provider API keys out of SQLite into the macOS Keychain (today they sit in plaintext in `chorux.db`).
- [x] Deterministic fixtures, signed builds, contribution guide, security policy — the public open-source release checklist (Developer ID notarization credentials remain a maintainer setup step).

## 14. Explicitly not building (and why)

- **Adapters for 27 third-party CLI agents.** Orca's whole product is BYO-agent; ours is the engine itself. One or two adapters could come later — it is not the moat.
- **Mobile app / remote SSH fleet / cloud VMs.** We are local-first on purpose; §7 automations + webhooks give the away-from-desk value at ~1% of the cost.
- **Computer use over the accessibility tree, iOS/Android emulator bridges.** Huge permission surface; the live-preview loop already covers most UI QA, and §5 keeps it legible.
- **Split panes and a per-worktree Chromium.** Our single resizable canvas is a deliberate design decision; revisit only if multi-agent work becomes visual.
- **Per-bot Slack apps and a cloud relay.** The webhook trigger covers "Slack starts a run" without us operating a relay.
- **RRULE schedules and a run/task/dispatch DAG.** Cron presets + our swarm + ask gates are enough at our scale; Orca itself keeps its DAG behind an Experimental flag.

## 15. UI references worth borrowing from

- [ ] **[chat-on-steroids](https://github.com/totec448-spec/chat-on-steroids)** — a very polished chat UI to mine for ideas. Take the look (composer, message layout, motion), not the code: audit what fits Chorux's single-canvas harness, adapt it to our theme variables (`--agent-accent`, graphite/midnight), and keep our own interaction model.
