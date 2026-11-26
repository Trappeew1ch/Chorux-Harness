# Contributing to Chorux

Thanks for helping improve Chorux. This guide covers local development, tests, security, and release hygiene. By submitting a contribution, you confirm that you have the right to contribute it and agree that it is licensed under the repository's [MIT License](LICENSE).

## Prerequisites

- [Bun](https://bun.sh) **1.4.4**, matching CI and `bun.lock`.
- Git.
- Python 3 for the local preview server used by the acceptance tests.
- FFmpeg with `ffmpeg` and `ffprobe` on PATH for the media tests.
- For desktop development on macOS: Rust and Xcode Command Line Tools.
- For Linux desktop development: Rust and the Tauri 2 WebKitGTK development packages for your distribution.

Node.js is not required for the documented Bun workflows.

## Set up and verify

From the repository root:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test:all
bun test apps/server/test
bun run build:ui
```

`test:all` runs the package tests and `e2e` acceptance suite. The server tests under `apps/server/test` are currently separate, so CI and contributors run them explicitly. Tests use the mock provider or local HTTP fixtures and must not require paid provider credentials or external network access.

For the desktop shell:

```bash
bun run dev:desktop
bun run build:desktop
```

Desktop builds require the Rust/Tauri prerequisites. Do not commit generated `dist`, `target`, `gen`, sidecar binaries, local databases, logs, or `.env` files.

## Making a change

Fork [Chorux-Harness](https://github.com/Trappeew1ch/Chorux-Harness/fork), create a branch in your fork, and open a pull request against `main`. Maintainers review the diff and verification results before merging.

1. Read [README.md](README.md), [TODO.md](TODO.md), and the relevant package before changing behavior.
2. Keep changes focused. Do not mix refactors, dependency upgrades, and feature work in one pull request.
3. Add or update tests for behavior changes. Never weaken a security check to make a test pass.
4. Run the verification commands above. For fixture work, follow [Deterministic fixtures](docs/DETERMINISTIC-FIXTURES.md) and the [benchmark guide](bench/README.md).
5. Open a pull request with the problem, approach, test evidence, screenshots for UI changes, and any security or migration impact.
6. Keep commits reviewable and use a clear imperative subject, for example `fix: reject stale edits after re-anchoring`.

Preserve the local-first design: loopback networking, explicit approval for dangerous commands, redacted provider settings, no telemetry, and no cloud dependency for core use. Treat saved workflows and installed plugins as trusted local code unless a change explicitly establishes a stronger boundary.

## Secrets and user data

- Never commit API keys, cookies, signing certificates, private keys, notarization credentials, real `chorux.db` files, or user workspace contents.
- Use synthetic fixtures and environment variables for local credentials. `.env` is ignored; `.env.example` may document variable names only.
- Do not paste secrets into logs, screenshots, test output, or pull requests.
- Report suspected exposure through [SECURITY.md](SECURITY.md), not a public issue. Revoke exposed credentials immediately.

## Releases

Only maintainers publish releases. Follow [docs/RELEASE.md](docs/RELEASE.md), including fixture checks, locked builds, reproducibility evidence, macOS signing/notarization, checksum verification, and rollback preparation. Signing identities and secrets are never stored in source or supplied to pull-request workflows.

## Code of conduct

Be respectful, assume good faith, and review behavior rather than people. Harassment, discrimination, threats, and publication of private security reports or personal data are not acceptable. Maintainers may remove abusive content and restrict participation. Report conduct concerns privately to a repository maintainer.
