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
