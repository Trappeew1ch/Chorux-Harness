# Chorux benchmarks

## Read the results

- [Chat switch timings and raw samples](../website/src/data/measurements/chat-switch.json)
- [Offline harness scenario report](../website/src/data/measurements/offline-harness.json)
- [Shared-model invoice pilot and provider outcomes](../website/src/data/measurements/invoice-comparison.json)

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

## Shared-model invoice task

The [fixture](fixture.mjs) seeds a small JavaScript project with a buggy invoice discount calculation. Each run gets a clean workspace and the same prompt. The [external verifier](verify.mjs) runs six cases, checks that the sample tests and package file are intact, rejects unexpected files, and checks that the implementation preserves the input. The timer includes launching the harness, software setup within the run, tool calls and model inference. It stops before the independent verifier runs.

The runner rotates order between Chorux and OpenCode. Both send calls to the same OpenCode Zen Chat Completions endpoint using the same model ID, provider-default sampling, an eight-request cap, an 8,000-token per-request output cap, and a 120-second timeout. It sums provider-reported input and output across successful requests. Cached input is reported separately when supplied. Missing usage stays `null`. Don’t treat retry waits, incomplete runs, or unverified changes as successful task times.

```sh
bun bench/compare.mjs --repeat 3 --output /tmp/invoice-comparison.json
```

The default route uses the provider’s public credential for the pinned free model. If your OpenCode Zen account has direct access, export its `OPENCODE_API_KEY` through your normal local secret mechanism before running the command. The runner never reads another agent’s credential store, forwards the key only to the fixed Zen endpoint, and leaves it out of logs and reports. A 401, 403, or 429 stops the shared-route run. Verify the current provider terms and model availability before running. [OpenCode Console models](https://opencode.ai/docs/console/models/)

### November 26 pilot

The shared direct route returned HTTP 429. A separate, short OpenCode-native connectivity check succeeded with the same model ID. The blocked rows record provider errors, not comparable task latency or model output. Codex and Claude Code require a compatible route for the same model before they can join this experiment. Comparative claims require fully observed repeat runs. A single task is a pilot for the wider suite.

## Propose a benchmark

Use a synthetic, independently verifiable fixture. Document versions, model and provider, routing, tool permissions, cache state, and budgets. Keep provider credentials and private workspace data out of artifacts. Submit the fixture, raw outcomes including failures, and methodology changes in a pull request.
