# Release checklist

This is the documentation/CI portion of [TODO.md](../TODO.md) §13. The OS-level sandbox, MCP client/OAuth, and macOS Keychain migration are implemented. Provider keys are migrated out of SQLite on macOS. A protected signing workflow exists, but no public artifact may be released until maintainer credentials are provisioned and a real signed/notarized candidate passes every check below.

A public desktop release must not be published until those blockers are closed and the checks below pass. Development builds may be unsigned; public macOS releases may not.

## 1. Release candidate gates

- [ ] Merge the release changes to the default branch and confirm CI is green on both `macos-latest` and `ubuntu-latest`.
- [ ] CI must run `bun install --frozen-lockfile`, `bun run typecheck`, `bun run test:all`, the separate server tests, and `bun run build:ui`.
- [ ] Confirm `package.json`, `apps/desktop/package.json`, `apps/desktop/src-tauri/tauri.conf.json`, and `apps/desktop/src-tauri/Cargo.toml` have the same release version. Do not edit generated lockfiles unless dependency resolution intentionally changed them.
- [ ] Run `bun install --frozen-lockfile` and `cargo fetch --locked` from `apps/desktop/src-tauri`; both lockfiles must remain unchanged.
- [ ] Run `bun run test:all` and `bun test apps/server/test` twice in clean processes with no real provider credentials. Follow [DETERMINISTIC-FIXTURES.md](DETERMINISTIC-FIXTURES.md); compare stable outputs, not timestamps, IDs, ports, or random canvas pixels.
- [ ] Review the diff for credentials, user data, local databases, generated bundles, signing material, and accidental changes to security controls.
- [ ] Confirm [SECURITY.md](../SECURITY.md) has a working private GitHub vulnerability-reporting channel.
- [ ] Create an annotated release tag `vX.Y.Z` from the reviewed commit. Use a maintainer signing key for the tag if one is configured; never invent or share an identity. Tags and published assets are immutable once released.

## 2. Reproducible build evidence

Reproducibility means the same source, toolchain, environment, and architecture produce the same payload. Locked dependencies are necessary but not sufficient. The current repository does not yet have evidence that Bun's compiled sidecar or a notarized DMG is byte-for-byte reproducible.

For each candidate:

1. Use a clean checkout of the release tag, a clean target directory, and a non-interactive macOS runner. Record the commit SHA, `bun --version`, `rustc -Vv`, `cargo --version`, `xcodebuild -version`, Xcode/CLT version, macOS version, and architecture.
2. Use a fixed absolute build path and identical environment for both builds. Set `CARGO_INCREMENTAL=0`. Set `SOURCE_DATE_EPOCH` to the tag commit timestamp, but verify whether every tool honors it rather than assuming it does.
3. Build twice, for example with `bun run build:desktop`, and compare the unsigned app payload and compiled sidecar. Record SHA-256 checksums and explain any difference.
4. If unsigned payloads differ because of embedded paths, timestamps, archive metadata, or tool output, stop and fix the build or document the limitation. Do not market the release as reproducible without matching evidence.
5. Code signatures, notarization tickets, and DMG creation can change outer artifact bytes even when the payload matches. Keep the pre-signing comparison separate from final signed-artifact checksums.

The release verifier validates artifact structure and integrity; it does not prove that two builds are reproducible.

## 3. macOS signing and notarization

Signing is wired in `.github/workflows/release.yml` but intentionally fails closed when any required secret is missing. No certificate, signing identity, Apple account, or notarization secret is present in this repository.

### Required maintainer setup

- A **Developer ID Application** certificate and its private key in the signing runner's login keychain. Record the exact identity locally; do not put it in source unless it is intentionally public metadata.
- An App Store Connect API key with notarization access, or an approved app-specific-password flow. The API-key flow is preferred.
- A protected release environment with required reviewers and access limited to maintainers. Forked pull requests must never receive signing or publishing secrets.

Suggested GitHub environment secret names, with no values supplied here:

| Secret | Purpose |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Password for that `.p12` |
| `KEYCHAIN_PASSWORD` | Password for a temporary CI keychain |
| `APPLE_SIGNING_IDENTITY` | Exact signing identity owned by the maintainer |
| `APPLE_API_ISSUER` | App Store Connect API issuer |
| `APPLE_API_KEY` | App Store Connect API key ID |
| `APPLE_API_KEY_P8_BASE64` | Base64-encoded `.p8`, materialized to a mode-0600 temporary file |

Delete temporary keychains, certificates, and `.p8` files in an always-run cleanup step. Mask secrets, never echo them, and upload logs only after checking they contain no credentials.

### Candidate sequence

1. Build the app with the locked inputs. Sign the app and all embedded code with the maintainer's Developer ID Application identity and the hardened runtime.
2. Verify the signature with `codesign --verify --deep --strict` and inspect it with `codesign -dv --verbose=4`.
3. Submit a ZIP of the app for notarization with `xcrun notarytool submit ... --wait` using the configured credentials. This step uploads to Apple and belongs in the protected signing environment, not in `verify-release.sh`.
4. Accept the notarization result and run `xcrun stapler staple` on the app. Create the DMG from the stapled app.
5. Submit and staple the DMG as well. Validate both tickets with `xcrun stapler validate` and confirm Gatekeeper acceptance with `spctl --assess --type execute`.
6. If any signing, notarization, stapling, or trust check fails, discard the candidate. Do not publish an unsigned or partially notarized fallback.

## 4. Stage and verify artifacts

Use `gh workflow run release.yml --ref main` to build and smoke-test the Windows x64 NSIS candidate. The Windows runner installs it into a temporary directory, launches the installed desktop app and verifies that the bundled UI loads. It also checks the Git Bash command runner. Download the candidate with `gh run download --name chorux-windows-x64-candidate RUN_ID`.

A stable version tag runs the Windows checks and the signed macOS jobs for Apple Silicon and Intel. The publish job verifies the short list of artifacts, stages a GitHub Release as a draft, uploads the installers and checksums, and publishes the draft. Maintain a matching `## VERSION` entry in [CHANGELOG.md](../CHANGELOG.md).

The verifier's required contract is:

| Platform | Required artifacts |
| --- | --- |
| Common | `LICENSE`, `SECURITY.md`, `chorux-X.Y.Z-source.tar.gz` |
| macOS | `Chorux_X.Y.Z_aarch64.app.tar.gz` or `_x86_64`, plus matching `.dmg` |
| Linux | `Chorux_X.Y.Z_amd64.AppImage` or `_aarch64` |

Optional files in the staging directory are checksummed too. The source archive must use the `chorux-X.Y.Z/` prefix and contain the release documentation, CI workflow, lockfiles, Tauri config, and verifier script. The app archive must contain a single top-level `Chorux.app` with the desktop executable, bundled `chorux-server` sidecar, and UI resources. On macOS the verifier also mounts the DMG read-only and applies the same structural and trust checks to the app inside it.

Example macOS staging from the repository root:

```bash
VERSION=0.1.0
ARCH=aarch64 # use x86_64 for an Intel build
TAG="v$VERSION"
STAGE="dist/release/$TAG"
BUNDLE="apps/desktop/src-tauri/target/release/bundle/macos"

mkdir -p "$STAGE"
cp LICENSE SECURITY.md "$STAGE/"
cp "$BUNDLE/Chorux_${VERSION}_${ARCH}.dmg" "$STAGE/"
COPYFILE_DISABLE=1 tar -cf - -C "$BUNDLE" Chorux.app \
  | gzip -n > "$STAGE/Chorux_${VERSION}_${ARCH}.app.tar.gz"
git archive --format=tar --prefix="chorux-${VERSION}/" "$TAG" \
  | gzip -n > "$STAGE/chorux-${VERSION}-source.tar.gz"

# Set EXPECTED_SIGNING_IDENTITY to the exact Developer ID identity you own.
scripts/verify-release.sh --platform macos --arch "$ARCH" "$VERSION" "$STAGE" \
  > "$STAGE/SHA256SUMS"
```

The script prints only checksum lines to stdout; status goes to stderr. It never signs, notarizes, creates a release, or uploads anything. `--unsigned` exists only for development fixture checks and must never be used to approve a public release.

For a Linux AppImage candidate, stage the matching Tauri AppImage and common artifacts, then run:

```bash
scripts/verify-release.sh --platform linux --arch amd64 "$VERSION" "$STAGE" \
  > "$STAGE/SHA256SUMS"
```

Linux verification is structural and checksum-only; define a Linux code-signing and distribution policy before promising verified Linux binaries.

Before publishing, independently check the generated manifest (`shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux), inspect the final release notes, and attach the source archive, binary artifacts, and `SHA256SUMS`. Do not upload the staging directory's temporary or hidden files.

## 5. Rollback and incident response

Before publishing:

- [ ] Retain the previous release tag, artifacts, `SHA256SUMS`, release notes, and signing/notarization status. Do not store secrets in the rollback record.
- [ ] Identify who can mark a release as latest, yank a bad release, and publish a security advisory.
- [ ] Confirm the previous known-good installer still downloads and verifies.

After a bad release:

1. Stop further promotion and mark the affected release as withdrawn/yanked where the hosting platform supports it. Do not silently replace assets under the same version.
2. Restore the previous known-good version as the recommended download and publish an incident note with affected tags and checksums.
3. If signing material may be compromised, revoke the certificate, rotate the App Store Connect API key or app-specific password, rebuild from a clean tag, and re-notarize. Coordinate public disclosure through the private security channel.
4. Ship fixes under a new patch version, run the full checklist again, and publish new checksums. The project has no configured in-app updater, so rollback currently means users manually install the previous version.

## Remaining release work

- Provision the Developer ID certificate, notarization credentials, and protected release environment; their values and identities are intentionally unknown here.
- Run the protected signing workflow on a release tag and independently verify the uploaded candidate before publishing.
- Prove reproducibility with two clean builds; the workflow verifies trust and structure but does not claim byte-for-byte reproducibility.
- Establish Linux signing/distribution requirements if Linux binaries will be published.
