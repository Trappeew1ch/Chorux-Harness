# Computer-Use Benchmarks (Stage 0–1)

This suite runs a deterministic, loopback-only CRM web application (`crm-server.ts`), drives real headless Chromium via Chorux's CDP stack, and grades outcomes with an independent verifier (`verifier.ts`) that holds a per-run secret token unreachable from page scripts.

## Single command reproduction

Quick diagnostic comparison (10 warm repeats per cell, 5 warmup, 5 cold):

```sh
bun bench/computer-use/run.ts --mode compare --warm 10 --warmup 5 --cold 5 --out bench/computer-use/results/stage0-1
```

Full warm report (100 warm repeats after 5 warmup and 20 cold):

```sh
bun bench/computer-use/run.ts --mode compare --warm 100 --warmup 5 --cold 20 --out bench/computer-use/results/stage0-1-full
```

Outputs written to `--out`:
- `samples.jsonl` — raw sanitized trial timings and phase breakdowns (`sleepMs`, `snapshotMs`, `transportMs`, `appWaitMs`, `verifyMs`)
- `summary.json` — environment metadata, source tree hash, nearest-rank `p50`/`p95`/`p99`, Wilson 95% CIs, and Stage 1 functional check results
- `report.md` — Markdown comparison table
