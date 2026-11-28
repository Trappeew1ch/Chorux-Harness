import { START_EN } from "./docs.public";

export type DocBlock =
  | { t: "h2"; id: string; text: string }
  | { t: "h3"; text: string }
  | { t: "p"; text: string }
  | { t: "ul"; items: string[] }
  | { t: "ol"; items: string[] }
  | { t: "code"; lang: string; lines: string[] }
  | { t: "note"; label: string; text: string }
  | { t: "table"; head: string[]; rows: string[][] };

export interface DocPage {
  slug: string;
  group: string;
  title: string;
  description: string;
  blocks: DocBlock[];
}

export const DOC_GROUPS = ["Start", "Engine", "Workflows", "Reference"] as const;

export const DOCS: DocPage[] = [
  ...START_EN,
  {
    slug: "architecture",
    group: "Engine",
    title: "Architecture",
    description: "Where the boundary between the harness, the model and the UI actually sits.",
    blocks: [
      {
        t: "p",
        text: "A model is not an agent. The harness decides whether a session succeeds: context assembly, tool execution, file safety, verification, retries, checkpointing, streaming, preview feedback and persistence. The same model can look excellent in one harness and mediocre in another.",
      },
      { t: "h2", id: "packages", text: "Packages" },
      {
        t: "code",
        lang: "text",
        lines: [
          "apps/",
          "  server/        Hono + Bun.serve: sessions, SSE, uploads, preview proxy, settings",
          "  desktop/       React + Vite workspace, Tauri shell, bundled sidecar",
          "packages/",
          "  core/          domain types, events, effort ladder, glob helpers",
          "  storage/       bun:sqlite schema and repositories",
          "  tools/         tool registry, file-state tracker, permission gate and output files",
          "  llm/           Anthropic and OpenAI streaming adapters, presets, mock",
          "  engine/        QueryEngine, prompt blocks, compaction, steering, shadow git",
          "  ultracode/     VM orchestrator, pool, scope locks, worktrees, verifier",
          "  goal/          autonomous controller, deterministic verify, evaluator, state",
          "  ingest/        folder maps, video frames, image prep, STT adapter",
          "e2e/             acceptance tests over HTTP/SSE plus a real wire test",
        ],
      },
      { t: "h2", id: "why-bun", text: "Why Bun" },
      {
        t: "ul",
        items: [
          "TypeScript runs directly — no build step for the agent core or the server.",
          "`Bun.serve` handles SSE and the preview proxy with very little overhead.",
          "`bun:sqlite` gives a synchronous local store without a daemon.",
          "`bun build --compile` produces one server binary that Tauri bundles as a sidecar.",
        ],
      },
      { t: "h2", id: "request", text: "Request lifecycle" },
      {
        t: "ol",
        items: [
          "The UI posts a message to `/api/sessions/:id/messages`.",
          "The server persists it and starts `QueryEngine.run`.",
          "The engine builds an immutable global prompt block and a dynamic session block.",
          "The provider call streams text, thinking, tool calls and usage.",
          "Tool calls batch: read-only in parallel, writers serialised, checkpoint before each write.",
          "Results are persisted, spilled when large, and fed back into the loop.",
          "The loop stops on a final answer, an abort, the turn cap or a repeat guard.",
        ],
      },
      {
        t: "p",
        text: "The same engine runs normal chat, `Task` subagents, Ultracode workers, goal-mode turns, and internal `/plan` and `/skill` prompts. A subagent is not a special code path — it is a fresh context with a restricted toolset.",
      },
      { t: "h2", id: "state", text: "Stateful by design" },
      {
        t: "p",
        text: "The server outlives the window. A run continues if you close the app and reconnects when you open it, because the run owns its stream and the client is just a subscriber. That is also why checkpoints and goals are durable objects in SQLite rather than UI state.",
      },
    ],
  },
  {
    slug: "harness",
    group: "Engine",
    title: "The harness",
    description: "The seven laws, prompt caching, compaction and the spill-file contract.",
    blocks: [
      {
        t: "p",
        text: "Read, Edit, Write, Glob, Grep, Bash and Task form the core registry. ToolSearch can bring in additional tools by capability, keeping their full schemas outside the initial context.",
      },
      { t: "h2", id: "laws", text: "The laws the engine enforces" },
      {
        t: "ul",
        items: [
          "**Read before edit.** An edit to a file that was not read in the session is refused. A write that would clobber a file changed on disk is refused until it is read again.",
          "**Nothing is truncated silently.** Output over the limit spills to a file and returns head, tail and a structure map.",
          "**Search, don't guess.** Regex over live files instead of embeddings.",
          "**Verify before claiming done.** The build, typecheck or test that exists in the project decides.",
          "**Minimal change.** No refactors the task did not ask for.",
        ],
      },
      { t: "h2", id: "cache", text: "Prompt cache" },
      {
        t: "p",
        text: "The static block is byte-identical for every turn and every worker. Anthropic receives it as an ephemeral `cache_control` system block, with the dynamic session block as a second breakpoint. OpenAI-compatible providers get a stable `prompt_cache_key` when the provider supports it. Reported `cachedTokens` are stored and shown in the context meter.",
      },
      {
        t: "note",
        label: "Why it matters",
        text: "A swarm of sixteen workers shares one prefix. Without a stable prefix you pay full input price sixteen times on the same instructions.",
      },
      { t: "h2", id: "compaction", text: "Compaction" },
      {
        t: "table",
        head: ["Layer", "Trigger", "Behaviour"],
        rows: [
          ["MicroCompact", "75% of the window", "Collapses old tool pairs into one-line summaries"],
          ["AutoCompact", "near the ceiling", "Summarises the middle, keeps the tail; three-failure circuit breaker"],
          ["FullCompact", "manual or forced", "Nine-section digest, every user message kept verbatim"],
        ],
      },
      {
        t: "p",
        text: "The digest re-injects current instructions and open files, and excludes hidden goal prompts. A compaction that fails three times stops retrying and surfaces the error instead of looping.",
      },
      { t: "h2", id: "spill", text: "Spill contract" },
      {
        t: "code",
        lang: "text",
        lines: [
          "… 1,284 lines spilled to .chorux/tmp/tool_outputs/9f3a.log",
          "--- head (40 lines) ---",
          "…",
          "--- structure (top-level keys, repeated shapes) ---",
          "…",
          "--- tail (40 lines) ---",
          "…",
          "read the middle with: Read offset=620 limit=80",
        ],
      },
      {
        t: "p",
        text: "The model gets enough structure to decide what to read next instead of guessing that the answer was in the part that got cut.",
      },
      { t: "h2", id: "steering", text: "Steering while it works" },
      {
        t: "p",
        text: "Messages sent mid-run enter a steering queue and are delivered to the running loop rather than forking a new turn. That is how you correct a wrong direction without losing the work already done.",
      },
    ],
  },
  {
    slug: "tools",
    group: "Reference",
    title: "Tools",
    description: "Core tools, browser checks, repository navigation, and on-demand extensions.",
    blocks: [
      {
        t: "p",
        text: "Seven tools form the core registry. ToolSearch can load full definitions for additional built-in tools and connected MCP servers on demand.",
      },
      { t: "h2", id: "core", text: "Always loaded" },
      {
        t: "table",
        head: ["Tool", "Purpose"],
        rows: [
          ["Read", "Files, images, PDFs and video frames with offset/limit"],
          ["Edit", "Exact string replacement, guarded by a content hash"],
          ["Write", "Whole-file write; parents created, staleness checked"],
          ["Glob", "File discovery by pattern, sorted by mtime"],
          ["Grep", "Regex over live files with glob filters and context lines"],
          ["Bash", "Persistent shell with background tasks and output spill"],
          ["Task", "A subagent with a clean context and a restricted toolset"],
        ],
      },
      { t: "h2", id: "planning", text: "Planning and tracking" },
      {
        t: "ul",
        items: [
          "`EnterPlanMode` and `ExitPlanMode` — read-only research, then a plan for approval.",
          "`TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`, `TaskStop` — durable work items with dependencies.",
        ],
      },
      { t: "h2", id: "collab", text: "Collaboration" },
      {
        t: "ul",
        items: [
          "`TeamCreate` and `TeamDelete` — shared mailbox and worktrees for a set of agents.",
          "`SendMessage` — direct or broadcast messages between agents.",
          "`AskUserQuestion` — a native question card instead of a vague prompt.",
          "`Advisor` — ask a stronger model mid-task without dumping the whole transcript.",
        ],
      },
      { t: "h2", id: "project-tools", text: "Working in a real project" },
      {
        t: "ul",
        items: [
          "`RepoMap` connects entry points, symbols, and local imports. A configured `Lsp` server provides definitions, references, and diagnostics.",
          "`Browser` opens and exercises a page, reads console and network events, and captures screenshots. Use `/doctor browser` to check the browser runtime.",
          "`TaskInput` sends input to an interactive terminal. `ShowInCanvas` opens a preview alongside the conversation.",
          "`InstallSkill` can install a user-requested Git repository or local skill folder, including examples and other supporting files. The skill is available in the current session.",
          "Use `/connect` to connect fal or Supabase or install the optional CLI-Anything Hub skill from chat. Manage plugins and MCP connections in Settings.",
        ],
      },
      { t: "h2", id: "io", text: "I/O and discovery" },
      {
        t: "ul",
        items: [
          "`WebFetch` — a page as clean Markdown, cached for 15 minutes.",
          "`WebSearch` — titles, canonical URLs and snippets.",
          "`Skill` — load an on-demand instruction bundle from `.chorux/skills` or `.claude/skills`.",
          "`InspectVideoFrames` — frames between two timestamps with burned-in timecode.",
          "`NotebookEdit` — cell-level edits that keep the `.ipynb` structure valid.",
          "`TaskOutput` — stream stdout from a background task.",
          "`ToolSearch` — discover tools whose schemas were withheld to save context.",
        ],
      },
      {
        t: "note",
        label: "Permissions",
        text: "Dangerous shell patterns require an explicit approval in the UI. Without a viewer they time out as denied. The tool allow-list is a schema filter today; enforcement before dispatch is on the roadmap.",
      },
    ],
  },
  {
    slug: "ultracode",
    group: "Workflows",
    title: "Ultracode",
    description: "How an orchestration script becomes a pool of workers, locks, worktrees and a verdict.",
    blocks: [
      {
        t: "p",
        text: "Ultracode is a mode of one turn, not a separate product. The strongest reasoning stop on the composer turns your request into a JavaScript orchestration script that runs inside a capability-limited `node:vm` context with no `process`, `require`, `fetch` or timers.",
      },
      { t: "h2", id: "api", text: "The script API" },
      {
        t: "code",
        lang: "js",
        lines: [
          "const plan = await spawnAgent({",
          "  role: 'architect',",
          '  prompt: "Map the postcode validation surface. Return the files that matter.",',
          "})",
          "",
          "const results = await runTeam(plan.files.map((f) => ({",
          "  role: 'worker',",
          "  scope: [f],            // write-scope lock, serialised on overlap",
          "  prompt: `Rewrite validation in ${f} and add a failing-then-passing test.`,",
          "})))",
          "",
          "const verdict = await verifyDiff({ focus: 'Canadian and Irish postcodes' })",
          "if (!verdict.pass) throw new Error(verdict.reason)",
        ],
      },
      { t: "h2", id: "pool", text: "The pool" },
      {
        t: "ul",
        items: [
          "16 workers concurrently by default, hard cap 1,000 per run.",
          "Overlapping write scopes serialise; disjoint scopes run in parallel.",
          "Workers can be isolated in git worktrees and merged back after a pass.",
          "A verifier is mandatory: a run cannot report done without one.",
        ],
      },
      { t: "h2", id: "routing", text: "Model routing" },
      {
        t: "p",
        text: "Five routing slots — architect, worker, verifier, evaluator, advisor — each with its own provider and model. A strong architect can plan while cheap, fast workers execute, which is where most of the cost saving comes from. Unconfigured slots fall back to the session model so a run never dies on configuration.",
      },
      {
        t: "code",
        lang: "text",
        lines: [
          "/route architect anthropic claude-opus-4-5",
          "/route worker   opencode  deepseek-v4.1-flash",
          "/route verifier anthropic claude-sonnet-5",
        ],
      },
      { t: "h2", id: "goals", text: "Goal mode" },
      {
        t: "p",
        text: "A goal is an end state plus bounds: a verify command, a turn budget and a cost ceiling. The controller runs turns until an independent evaluator accepts the state or a bound is hit. The contract and the evaluator's rejection reasons are shown in chat, and hidden prompts never appear in the transcript or the API.",
      },
      {
        t: "code",
        lang: "text",
        lines: [
          '/goal "bun test checkout is green" --verify "bun test checkout" --turns 30',
          "/goal pause",
          "/goal resume",
          "/goal stop",
        ],
      },
      {
        t: "note",
        label: "Security",
        text: "`node:vm` limits capability, it does not harden. A saved orchestration script is trusted local code. The OS-level sandbox for Bash is a separate roadmap item.",
      },
    ],
  },
  {
    slug: "preview",
    group: "Workflows",
    title: "Live preview & canvas",
    description: "The proxy, the console bridge and the element picker that puts a selector in your prompt.",
    blocks: [
      {
        t: "p",
        text: "The server proxies a localhost dev server same-origin, injects a console and error bridge, and adds an inspect-element picker. `console.error` and failed requests are relayed into the conversation automatically, so the agent reads its own bugs without you copying anything.",
      },
      { t: "h2", id: "flow", text: "The loop it creates" },
      {
        t: "ol",
        items: [
          "The agent edits a file and the dev server reloads.",
          "A console error or a failed request appears in the transcript.",
          "The agent fixes the cause, not the symptom it can see.",
          "You click the element you dislike; its selector and computed styles land in the prompt.",
        ],
      },
      {
        t: "note",
        label: "Known limits",
        text: "HMR websockets are not proxied — an edit triggers a reload instead of a hot swap. The proxy strips CSP and X-Frame-Options and rewrites paths heuristically, which is fine for localhost and is not a security boundary.",
      },
      { t: "h2", id: "canvas", text: "Why one canvas" },
      {
        t: "p",
        text: "Chorux has a single resizable canvas rather than split panes per worktree. The transcript and the artifact share one window; anything else is a tab. Multi-agent work happens in the swarm pane, not in six competing browsers.",
      },
    ],
  },
  {
    slug: "checkpoints",
    group: "Workflows",
    title: "Checkpoints & diffs",
    description: "Shadow git, restore, and how to review a run without leaving the transcript.",
    blocks: [
      {
        t: "p",
        text: "Before every write, the engine records a shadow-git snapshot. Checkpoints are cheap, they do not touch your index, and they appear inline in the transcript as collapsed work bursts with `+A/−D` stats.",
      },
      { t: "h2", id: "restore", text: "Restore" },
      {
        t: "ul",
        items: [
          "Restore from a checkpoint row in the transcript, or from the Diffs tab.",
          "`POST /api/checkpoints/:id/restore` restores files to that snapshot.",
          "History and compaction state are not rewound — a restore is a file operation, not a time machine.",
        ],
      },
      {
        t: "note",
        label: "Honest gap",
        text: "After a restore, the next request can still reason about an edit that no longer exists. Binding a checkpoint to a message cursor and a goal state is on the roadmap.",
      },
      { t: "h2", id: "review", text: "Review" },
      {
        t: "p",
        text: "The Diffs tab shows the run as hunks with line-level notes. Sending notes batches them into a single prompt, because sending them one at a time makes the agent swing back and forth. An inline diff comment flow with content-hash re-anchoring is the next item.",
      },
    ],
  },
  {
    slug: "goals",
    group: "Workflows",
    title: "Goals & autonomy",
    description: "Bounded autonomy: a verify command, a turn budget, a cost ceiling and an evaluator.",
    blocks: [
      {
        t: "p",
        text: "Autonomy without bounds is a bill. A goal is a contract: an end state, a command that proves it, and limits on how long and how expensive the attempt may get.",
      },
      { t: "h2", id: "contract", text: "The contract" },
      {
        t: "code",
        lang: "text",
        lines: [
          "/goal <end state> --verify \"<command>\" --turns <n> --budget <usd>",
        ],
      },
      {
        t: "ul",
        items: [
          "**Deterministic first.** The verify command runs before any model is asked for an opinion.",
          "**Independent evaluator.** A separate model call evaluates the state and returns a verdict with a reason.",
          "**Hard bounds.** Set a maximum number of turns. A dollar budget also applies when prices are known.",
          "**Visible reasons.** Rejections are rendered in chat; hidden prompts never are.",
        ],
      },
      { t: "h2", id: "periodic", text: "Recurring work in a chat" },
      { t: "p", text: "Use /loop to check the same thing periodically while the local engine is running. Choose an interval from 15 seconds to an hour and 1 to 10 runs. A busy chat postpones the next check." },
      { t: "code", lang: "text", lines: ["/loop 5m --runs 3 Check whether the local build finished", "/loop status", "/loop stop"] },
      { t: "p", text: "/ship reviews local Git changes, attempts to fix blocking findings, and rechecks the result. /verify checks project behavior. /recipe lists evidence-based workflows for QA, migration, review, and release preparation." },
      { t: "h2", id: "state", text: "State on disk" },
      {
        t: "p",
        text: "Goal state persists in a file alongside SQLite records so a restart can resume the same run ID. When provider prices are unknown, the budget falls back to binding on turns — the constraint that always exists.",
      },
      {
        t: "note",
        label: "Gap",
        text: "The dollar budget depends on usage with known pricing. Set a turn limit to bound work regardless of provider.",
      },
    ],
  },
  {
    slug: "memory",
    group: "Workflows",
    title: "Persona & memory",
    description: "AGENT.md and MEMORY.md — portable, diffable, user-editable.",
    blocks: [
      {
        t: "p",
        text: "Standing instructions and accumulated facts are plain Markdown in the workspace, not database state. You can read them, diff them, commit them and delete them.",
      },
      {
        t: "table",
        head: ["File", "Injected as", "Cap"],
        rows: [
          ["`AGENTS.md` / `CLAUDE.md`", "Project rules chain", "First match wins"],
          ["`AGENT.md`", "Persona, tone, standing rules", "After AGENTS.md"],
          ["`MEMORY.md`", "Facts, one bullet per line", "8 KB prompt, 2,000 lines disk"],
        ],
      },
      {
        t: "code",
        lang: "text",
        lines: ["/memory", "/memory add <fact>", "/memory clear"],
      },
      {
        t: "p",
        text: "Editing both files from Settings, and a nightly tool-less tidy-up that consolidates memory, are on the roadmap.",
      },
    ],
  },
  {
    slug: "security",
    group: "Reference",
    title: "Security",
    description: "Local access, tool permissions, and private vulnerability reporting.",
    blocks: [
      {
        t: "note",
        label: "Read this first",
        text: "Chorux can execute shell commands as your user. It is a local developer tool bound to loopback, with no authentication. Do not expose the port, and do not run it on a shared machine you do not trust.",
      },
      { t: "h2", id: "today", text: "In place today" },
      {
        t: "ul",
        items: [
          "Loopback bind by default; there is no remote mode.",
          "Dangerous shell patterns require an explicit UI approval and time out as denied without a viewer.",
          "Provider keys live in local SQLite inside a `0700` directory; the API returns only `hasKey`.",
          "Uploads are path-sanitised under the data directory.",
          "Read-before-edit and content hashes prevent an agent from overwriting a file it has not seen.",
          "Checkpoints mean a bad write is recoverable.",
        ],
      },
      { t: "h2", id: "not-yet", text: "Not in place yet" },
      {
        t: "ul",
        items: [
          "OS-level isolation depends on the platform and the chosen permission mode. Check the active mode before running a task.",
          "Treat the local data directory as sensitive. It can contain sessions and connection configuration.",
          "**The VM is capability-limited, not hardened.** Workflows are trusted code.",
          "**The preview proxy is same-origin.** It strips CSP and frame headers; messages are bound by source, not by window identity.",
          "External MCP tools can access data under their own configuration. Connect servers you trust.",
        ],
      },
      { t: "h2", id: "report", text: "Reporting" },
      {
        t: "p",
        text: "See the repository's security policy for private vulnerability reporting.",
      },
    ],
  },
  {
    slug: "gaps",
    group: "Reference",
    title: "Known gaps",
    description: "Platform coverage and integration limits in the open-source beta.",
    blocks: [
      {
        t: "p",
        text: "Connections differ in available tools, supported reasoning levels, and usage reporting.",
      },
      {
        t: "table",
        head: ["Area", "Current status"],
        rows: [
          ["Desktop packages", "Local debug bundle verified on macOS arm64. See GitHub Releases for signed installers."],
          ["Platform isolation", "Available permissions and sandbox support vary by operating system."],
          ["Model capabilities", "Reasoning levels, model discovery and billing data depend on the provider connection."],
          ["Checkpoints", "Tracked file changes can be restored. External service actions require separate recovery."],
        ],
      },
      { t: "h2", id: "bench", text: "On benchmarks" },
      {
        t: "p",
        text: "No benchmark numbers are claimed yet. A three-way plan against OpenCode and Pi exists, with tasks, acceptance scripts, repetitions and a reporting format — but the runs have not been executed. We will publish medians, spread and the raw transcripts, not a cherry-picked table.",
      },
    ],
  },
  {
    slug: "faq",
    group: "Reference",
    title: "FAQ",
    description: "The short answers, including the awkward ones.",
    blocks: [
      { t: "h2", id: "what", text: "What exactly is Chorux?" },
      {
        t: "p",
        text: "A desktop application that runs a Bun agent harness locally. It streams a conversation, executes tools against real files, keeps checkpoints, proxies your dev server into a canvas, and can fan a single turn out into a verified swarm.",
      },
      { t: "h2", id: "difference", text: "How is it different from running an agent in a terminal?" },
      {
        t: "p",
        text: "The window is not a terminal emulator with a chat box taped on. Preview, diffs, checkpoints, the swarm board and the goal contract are first-class surfaces. The server keeps running when the window closes, which a TUI cannot do.",
      },
      { t: "h2", id: "claude", text: "Is it a Claude Code clone?" },
      {
        t: "p",
        text: "It is a clean-room reimplementation of the behaviour that makes that experience good, with a different engine underneath and a desktop shell instead of a TUI. The tool names match because the mental model is the point. No proprietary source is vendored.",
      },
      { t: "h2", id: "cost", text: "What does it cost?" },
      {
        t: "p",
        text: "Chorux is open source under MIT. Provider charges depend on the account or endpoint you connect. The built-in mock demo needs no credentials.",
      },
      { t: "h2", id: "stars", text: "Where does the star count come from?" },
      {
        t: "p",
        text: "The website reads the public count from GitHub and caches the last valid result in your browser. You can always open the repository from the GitHub button.",
      },
      { t: "h2", id: "help", text: "How do I contribute?" },
      {
        t: "p",
        text: "Read CONTRIBUTING.md in the repository and share reproducible issues or open a pull request.",
      },
    ],
  },
  {
    slug: "privacy",
    group: "Reference",
    title: "Privacy",
    description: "This site collects nothing. Neither does the app.",
    blocks: [
      { t: "h2", id: "site", text: "This website" },
      {
        t: "ul",
        items: [
          "No analytics, no cookies, no fingerprinting, no third-party scripts beyond the font files.",
          "The GitHub star button makes one request to the public GitHub API and stores the result in your browser's localStorage for thirty minutes.",
          "Nothing is sent anywhere else.",
        ],
      },
      { t: "h2", id: "app", text: "The application" },
      {
        t: "ul",
        items: [
          "The server binds to loopback and has no account system.",
          "Code, prompts and files travel only to the provider you configured.",
          "There is no telemetry and no crash reporting.",
          "Provider keys stay in local SQLite inside a `0700` directory.",
        ],
      },
      {
        t: "note",
        label: "Your provider, your policy",
        text: "Once a request leaves your machine it is governed by the provider's terms. Chorux does not proxy your traffic through a service of ours.",
      },
    ],
  },
];

export function docBySlug(slug: string): DocPage | undefined {
  return DOCS.find((d) => d.slug === slug);
}
