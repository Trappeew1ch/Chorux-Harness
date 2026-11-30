# Changelog

Download installers and find checksums on [GitHub Releases](https://github.com/Trappeew1ch/Chorux-Harness/releases).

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
