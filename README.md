<p align="center"><img src="assets/chorux-mark.png" width="88" alt="Chorux"></p>

<h1 align="center">Chorux</h1>

<p align="center">An open-source desktop harness for coding agents.</p>

<p align="center">
  <a href="https://trappeew1ch.github.io/Chorux-Harness/en/">Website</a> ·
  <a href="https://trappeew1ch.github.io/Chorux-Harness/en/docs/">Documentation</a> ·
  <a href="docs/INSTALL.md">Installation</a> ·
  <a href="README.ru.md">Русский</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

![Chorux offline demo showing a completed task plan, its verification, and the Canvas](website/public/chorux-workspace.png)

Chorux runs coding agents in a local workspace backed by Bun, React, and Tauri. Follow a task from plan to verification, inspect the changes, and open the project preview beside the chat.

## What you can do

- **Talk first in Chat, act in Build.** New sessions open in fast `Chat` mode (`Auto` reasoning) for grounded Q&A, research, planning, Canvas previews, and read-only MCP/automations without unnecessary wait or file edits. Switch with `⌘.` (`/chat`, `/build`) or let action requests escalate automatically.
- **Work across code, media, strategy, and automations.** Build websites/apps, render motion-design videos, save strategy docs, automate browser/macOS workflows, and manage persistent scheduled `Automations`.
- **Talk to Dot, Chorux Harness, or any Bot live (`v0.6.0`).** Full-duplex voice calls (Gemini Live, OpenAI Realtime, or optional Local Live Voice Pack) with a floating Liquid Glass wave capsule, MacBook Notch Dynamic Island on macOS, voice approvals/questions, and muted-walkaway callouts.
- **Control macOS natively with Chorux Glide v5.** Automate desktop apps via native Accessibility & ScreenCaptureKit (`chorux-ax-helper`, bundled in macOS DMGs), up to 120-step autonomous missions, Unicode `paste`, real screenshot sharing, Esc kill-switch, and strict privacy exclusions.
- **Run Chief of Staff, Boards & Autonomous Bots.** Track open loops, tasks, generated deliverables (`Made`), and 7–90d token/cost analytics; delegate 24/7 missions with multi-model tier routing (`Mechanical` / `Creative` / `Orchestrator`), spend guardrails, and external CLI orchestrators (`Codex`, `Claude Code`, `agy`).
- **Choose a model for the work.** Use a supported cloud provider, an OpenAI-compatible endpoint, or a local model. Available reasoning levels depend on the model and connection.
- **Follow the agent’s plan and checks.** See completed steps, inspect command output and diffs, and open the run in Canvas.
- **Use Ultracode for complex tasks.** Configure compatible models by role and coordinate isolated work before reviewing the result.
- **Review or restore supported changes.** Compare file diffs and use checkpoints to recover changes the agent tracked.
- **Extend the workspace.** Add skills with their supporting files and configure plugins or MCP integrations from the desktop app.

## Quick start

Install Git and [Bun](https://bun.sh/) 1.4.4 or newer.

```sh
git clone https://github.com/Trappeew1ch/Chorux-Harness.git
cd Chorux-Harness
bun install --frozen-lockfile
bun run build:ui
CHORUX_PROVIDER=mock bun run dev
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). The offline demo needs no credentials. For real tasks, set the workspace to a project you trust and connect a model under **Settings → Providers**.

Get the desktop installer and verify its checksum in [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases). If you build from source, see the [installation guide](docs/INSTALL.md). Version history lives in the [changelog](CHANGELOG.md).

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/desktop` | React workspace and native Tauri shell |
| `apps/server` | Local HTTP service, events, and preview |
| `packages/engine` | Agent loop, session execution, and verification |
| `packages/llm` | Provider adapters and model capabilities |
| `packages/ultracode` | Work orchestration and verification |
| `packages/storage` | Local SQLite persistence |
| `website` | Public website and multilingual documentation |

```sh
bun run typecheck
bun run test:all
bun test apps/server/test
```

See [contributing](CONTRIBUTING.md), [security](SECURITY.md), and the [MIT license](LICENSE).

## Benchmarks

See the [measured results](https://trappeew1ch.github.io/Chorux-Harness/en/#benchmarks) and [reproduction guide](bench/README.md) for chat latency, offline harness checks, and the shared-model pilot.

[Fork the repository](https://github.com/Trappeew1ch/Chorux-Harness/fork) and open a pull request with the change and its checks. The [contribution guide](CONTRIBUTING.md) explains how maintainers review changes.
