# Deterministic fixtures

Chorux's automated tests must run offline, without paid provider credentials, real user data, or machine-specific golden files. This document defines the current fixture contract and the rules for adding new fixtures.

## Current fixture sources

There is no checked-in `e2e/fixtures` directory yet. The suites construct isolated workspaces and data directories under the system temporary directory and remove them afterward.

| Fixture | Source | Stable contract |
| --- | --- | --- |
| Mock model turns | `packages/llm/src/index.ts` (`MockProvider`) | Ordered scripted turns or the offline demo; no provider network calls |
| Demo skill | `e2e/acceptance.test.ts` | Synthetic `.chorux/skills/demo/SKILL.md` with fixed frontmatter and body |
| Dashboard | Mock provider's dashboard turn | `dashboard/index.html`, `styles.css`, and `app.js`; HTML contains `Revenue pulse` |
| Preview server | Mock provider Bash turn | Local `python3 -m http.server` on `CHORUX_DEMO_PORT` |
| OpenAI wire response | `e2e/real-provider.test.ts` | Loopback HTTP server returns fixed SSE and exercises a real file write |
| Provider settings | `apps/server/test/providers.test.ts` | In-memory SQLite and synthetic keys; no imported real credentials |

The acceptance and automation suites set `CHORUX_MOCK=1`, a temporary `CHORUX_DATA_DIR`, and a temporary `CHORUX_CWD`. The "real provider" test is a real HTTP/SSE round trip to a local fixture server, not a call to OpenAI.

## What is deterministic

- Model output and tool-call order for a given scripted conversation.
- Dashboard HTML/CSS bytes written by the mock provider.
- Demo skill content and semantic API outcomes.
- Synthetic wire payloads, token counts where explicitly scripted, and local tool effects.

Assertions should target these stable properties: file existence, exact fixture text, semantic event order, terminal state, redaction, and API invariants.

## What is intentionally variable

Do not snapshot or assert exact values for:

- temporary directory paths, loopback ports, session IDs, event IDs, or timestamps;
- elapsed durations, retry delays, or ordering between independent workers;
- shadow-git commit IDs, which include commit metadata;
- SQLite file bytes;
- the dashboard's canvas pixels, because `dashboard/app.js` uses `Math.random()` at browser runtime.

Ports are selected at runtime to avoid collisions. Keep it that way; do not introduce fixed public ports into parallel test suites.

## Adding a fixture

1. Prefer a scripted `MockProvider` turn or a loopback HTTP response when behavior is the subject under test.
2. Add static golden files under `e2e/fixtures/<name>/` only when exact bytes matter. Use UTF-8 with LF endings and no timestamps, random IDs, absolute paths, or secrets.
3. Copy fixtures into a temporary workspace before a test can mutate them. Tests must clean up data and workspaces in `afterAll`/`afterEach`.
4. Make failure output useful but redact credentials and avoid dumping entire user-like workspaces.
5. Run `bun run test:all` and `bun test apps/server/test` twice from clean processes. A deterministic test must not depend on the first run's database, ports, or generated files.
6. Document any new fixture and its stable assertions in the table above.

For a release, record the Bun version, OS/architecture, and test result for both runs. Binary reproducibility is a separate build requirement described in [RELEASE.md](RELEASE.md).
