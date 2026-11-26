# Security policy

## Private vulnerability reporting

**Do not report vulnerabilities in public issues, pull requests, discussions, or release comments.**

Use the repository's **Security → Advisories → Report a vulnerability** button to open a GitHub private vulnerability report. This is the approved private channel. Before announcing a public release, maintainers must enable private vulnerability reporting for the repository; no separate security email address is configured.

If the button is unavailable, do not publish details. Contact a repository maintainer through a private contact method on their GitHub profile and ask for a private reporting channel. If no such channel exists, wait for one to be published rather than opening a public report.

Include, when safe:

- affected version, operating system, and architecture;
- reproduction steps or a minimal proof of concept;
- expected versus actual behavior and security impact;
- any relevant logs with credentials, personal data, and workspace contents removed;
- whether the issue is already public and any disclosure deadline you are requesting.

Do not include live provider keys, signing material, real user data, or contents of private repositories. Test only against your own local installation and fixtures.

## Response and disclosure

Maintainers aim to acknowledge a private report within **3 business days**, provide an initial assessment within **7 business days**, and agree on a remediation and disclosure timeline with the reporter. These are targets, not guarantees; complex issues may take longer.

Please give us a reasonable opportunity to fix the issue before public disclosure. We will coordinate a GitHub Security Advisory and credit the reporter when they wish. We do not offer a paid bug bounty at this time.

## Supported versions

Security fixes are provided for the latest released `0.1.x` version. Older versions and development snapshots are not supported; upgrade to the latest release once a fix is available. Chorux is pre-1.0, so a fix may require a minor release.

## Scope and current limitations

Chorux runs a local Bun server and can execute shell tools with the user's permissions. Reports about command execution, path traversal, credential disclosure, local-server exposure, preview-proxy isolation, unsafe plugin or workflow trust boundaries, and release integrity are in scope.

Known limitations are tracked in [TODO.md](TODO.md) §13 and are not automatically vulnerabilities:

- the server binds to loopback by default but has no API authentication; do not expose its port;
- command permissions and OS-level sandbox availability vary with platform and session mode;
- provider API keys are currently stored in local SQLite under the data directory, not the macOS Keychain;
- MCP integrations act with their configured permissions; trust the servers you connect;
- `node:vm` is capability-limited, not a hardened security boundary.

When reporting credential exposure, revoke or rotate the affected key immediately. For signing or release incidents, include the release tag and artifact checksum but never the private key or certificate password.

## Safe harbor

We support good-faith security research. Do not access other people's data, degrade services, run destructive commands outside your own test workspace, or test against maintainer infrastructure. We will not pursue legal action for research that follows this policy.
