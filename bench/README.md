# Chorux benchmarks

## Read the results

- [Chat switch timings and raw samples](../website/src/data/measurements/chat-switch.json)
- [Offline harness scenario report](../website/src/data/measurements/offline-harness.json)
- [Three invoice runs with DeepSeek V4.1 Flash via OpenCode Go](../website/src/data/measurements/chorux-go-invoice.json)
- [macOS window and runtime physical memory](../website/src/data/measurements/desktop-memory.json)

Each report records the fixture, environment, and revision or source hash. The chart and links on the homepage use the same files.

## Time to display a chat

The browser fixture has 30 synthetic chats with 160 messages in each. The first series covers the initial chat and the first visit to each other chat. The second covers 87 visits where the selected chat is cached. The app records elapsed time until first visible chat content. The reported p50 and p95 are nearest-rank percentiles measured in one browser run. The samples share the same machine and session. Model inference is outside this measurement.

From the project root with Bun, Node.js, and Playwright installed:

```sh
bun install --frozen-lockfile
bun run build:ui
bench_deps="$(mktemp -d)"
npm install --prefix "$bench_deps" playwright
"$bench_deps/node_modules/.bin/playwright" install chromium
BENCH_PLAYWRIGHT_MODULE="$bench_deps/node_modules/playwright" bun bench/chat-switch.mjs /tmp/chat-switch.json
```

Use `BENCH_CHROME` to point at an existing Chromium-compatible executable. The script starts and stops its own loopback server on a temporary port and uses an isolated database.

## Harness verification

```sh
bun scripts/eval-harness.ts --output /tmp/offline-harness.json
```

This suite scripts the provider response and exercises work plans, terminal conditions, recovery, evidence invalidation, provenance, and usage persistence. The pass count is a regression measure for the harness.

## DeepSeek V4.1 Flash invoice task

The [fixture](fixture.mjs) seeds a small JavaScript project with a buggy invoice discount calculation. Each run gets a clean workspace and the same prompt. The [external verifier](verify.mjs) runs six cases, checks that the sample tests and package file are intact, rejects unexpected files, and checks that the implementation preserves the input. Use `--chorux` to allow the harness-owned `.chorux` state directory.

### Published Chorux samples

The three measurements use an already running desktop backend, the standard effort setting, and DeepSeek V4.1 Flash through a configured OpenCode Go connection. Elapsed time starts at prompt submission and ends at the terminal session state. The independent verifier runs afterwards. The token counts come from the session and run usage records. All three trial workspaces passed the six-case verifier when regraded with the harness state directory allowed.

Run with Chorux open and the Go connection set to `deepseek-v4.1-flash`. Each repetition creates a temporary workspace and a separate benchmark chat.

```sh
node bench/live-chorux.mjs --repeat 3 --output /tmp/chorux-go-invoice.json
```

### Matched Chorux and OpenCode trials

This runner alternates which harness goes first and includes startup in both timings. Both send to the documented Go Chat Completions endpoint with the same model ID, explicit DeepSeek effort, provider-default sampling, a 24-request cap, an 8,000-token output cap per request, and a 120-second timeout. Use `--effort low`, `high` (default), or `max` and `--max-requests` to vary the request cap.

Each request records time to headers, first streamed output, first reasoning, first text or tool-call output, and the end of the response. The report includes provider usage when available and counts exact repeat requests without recording payloads. It also measures time covered by requests and tools and the time outside both. Request and tool execution can overlap. Failed and timed-out runs retain their outcome in the report.

With a Go account that has access to the model, set `OPENCODE_GO_API_KEY` in your shell and run:

```sh
bun bench/compare.mjs --repeat 3 --effort high --output /tmp/invoice-comparison.json
```

The runner forwards the key only to OpenCode Go and uses a fresh routing session ID for each trial. HTTP 401, 403, and 429 stop the run. The [earlier Zen pilot](../website/src/data/measurements/invoice-comparison.json) is retained as a historical record. It did not produce comparable task times. [OpenCode Go model and endpoint reference](https://opencode.ai/docs/console/go)

## Physical memory on macOS

The published samples are physical footprint measurements from `/usr/bin/vmmap -summary <pid>` for the desktop window process and Bun sidecar on an Apple M5. Run the command separately for each process and record the current and peak physical footprints along with the OS version and machine. These samples cover two processes. WebKit starts its own helper processes.

## Propose a benchmark

Use a synthetic, independently verifiable fixture. Document versions, model and provider, routing, tool permissions, cache state, and budgets. Keep provider credentials and private workspace data out of artifacts. Submit the fixture, raw outcomes including failures, and methodology changes in a pull request.

## Computer-use Stage 0–1 stand

See [computer-use/README.md](computer-use/README.md). Reproduce Stage 0 vs Stage 1 on the local loopback CRM stand:

```sh
bun bench/computer-use/run.ts --mode compare --warm 10 --warmup 5 --cold 5 --out /tmp/chorux-cu-bench
```
