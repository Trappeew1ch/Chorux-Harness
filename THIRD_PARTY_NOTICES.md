# Third-Party Notices

This repository incorporates or adapts components from the following open-source projects:

## DS Bot (`Fei-Craft/DS-Bot`)
- Source: https://github.com/Fei-Craft/DS-Bot
- Copyright 2026 Fei2411 and the DS Bot contributors
- License: Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
- Adapted modules under `packages/bots/` (with TypeScript & Bun/Chorux runtime bindings):
  - Mention parser and room routing protocol (`mentions.ts`, `room-message.ts`, ported from `ds-bot/src/shared/mentions.js` and `ds-bot/src/host/room-message.js`)
  - Structured Agent Memory Repo format, secret/re-add guards, and BM25 recall (`memory-entries.ts`, `memory-search.ts`, `memory.ts`, ported from `ds-bot/src/host/memory*.js`)
  - SQLite Call & Return multi-bot coordination ledger and group/steward helpers (`coordination.ts`, `steward.ts`, `archive.ts`, adapted from `ds-bot/src/host/coordination-db.js`, `steward.js`, and `groups.js`)
  - Telegram formatting and long-poll bridge (`telegram.ts`, adapted from `ds-bot/src/host/im/platforms/telegram.js` and `ds-bot/src/host/im/format.js`)

## Freefall (`walidboulanouar/freefall`)
- Source: https://github.com/walidboulanouar/freefall
- Revision: `8921e06d6e568c18507f24c5beaf840bd7038c04`
- Copyright (c) 2026 Freefall contributors
- License: MIT License (https://opensource.org/licenses/MIT)
- Incorporated and adapted modules:
  - Native macOS Accessibility, ScreenCaptureKit, `ProcessIdentity`, `InputTap`, `KillSwitch`, `Executor`, `FixtureApp`, and protocol/client tests under `apps/desktop/native/ChoruxAX/`
  - Instant command matcher (`packages/engine/src/computer/instant.ts`, ported and extended from `src/freefall/instant.py`)
  - Command parser, safety gate, privacy app exclusions, and Esc kill switch (`packages/engine/src/computer/safety-gate.ts`, ported from `src/freefall/commands.py`, `src/freefall/safety/gate.py`, `src/freefall/privacy.py`, and `app/Sources/FreefallCore/Safety.swift`)
