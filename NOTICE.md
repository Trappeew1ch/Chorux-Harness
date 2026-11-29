# NOTICE

This file records third-party references whose ideas informed Chorux features.
Chorux does not contain code from the projects listed here unless a SHA is
pinned below.

## Bots (sidebar Harness | Bots, bot profiles, bot runs)

- Reference: **DS Bot** — https://github.com/Fei-Craft/DS-Bot (Apache-2.0)
- Reviewed at commit SHA `4a31316bb5c45aa7408c7157d09fd5ad26f7ee50` (branch `main`, 2026-11-28, release v0.4.2).
- No source files were copied from that repository.
- Reused idea (re-expressed with Chorux's own architecture): a *bot* is a
  long-lived identity with a pinned continuous conversation. In Chorux a
  `BotProfile` (apps/server/src/bots.ts) stores `id, name, role, model?,
  providerId?, notes?, sessionId?`; the `sessionId` points at an ordinary
  Chorux session that holds the history, statuses and the run result via the
  regular chat pipeline (`engine.run`). The shipped `Research` profile is
  seeded on first use. UX styling (round bots with eyes) is original work; the
  Dusk theme is not used.
- Chorux license: see LICENSE.
