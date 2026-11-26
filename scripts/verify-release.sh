#!/usr/bin/env bash
# Verify a staged Chorux release and print SHA-256 checksums to stdout.
# This script never signs, notarizes, publishes, or uploads anything.
set -euo pipefail
export LC_ALL=C

usage() {
  cat >&2 <<'EOF'
Usage:
  scripts/verify-release.sh [--platform macos|linux] [--arch aarch64|x86_64|amd64]
                            [--unsigned] VERSION ARTIFACT_DIR

VERSION may be a semantic version such as 0.1.0 or a tag such as v0.1.0.
The host platform and architecture are used by default.

macOS verification requires a Developer ID Application signature, hardened
runtime, notarization ticket stapled to both the app and DMG, and Gatekeeper
acceptance. Set EXPECTED_SIGNING_IDENTITY to the exact identity you own to pin
the signer. --unsigned is for development checks only, never publication.

Checksums are printed to stdout; progress and errors go to stderr. No files in
ARTIFACT_DIR are modified and nothing is uploaded.
EOF
}

die() {
  printf 'verify-release: error: %s\n' "$*" >&2
  exit 1
}

log() {
  printf 'verify-release: %s\n' "$*" >&2
}

platform=""
arch=""
unsigned=0
version=""
release_dir=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      [[ $# -ge 2 ]] || die "--platform requires a value"
      platform="$2"
      shift 2
      ;;
    --arch)
      [[ $# -ge 2 ]] || die "--arch requires a value"
      arch="$2"
      shift 2
      ;;
    --unsigned)
      unsigned=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "unknown option: $1"
      ;;
    *)
      if [[ -z "$version" ]]; then
        version="${1#v}"
      elif [[ -z "$release_dir" ]]; then
        release_dir="$1"
      else
        die "unexpected argument: $1"
      fi
      shift
      ;;
  esac
done

[[ -n "$version" && -n "$release_dir" ]] || { usage; exit 2; }
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] \
  || die "invalid semantic version: $version"

if [[ -z "$platform" ]]; then
  case "$(uname -s)" in
    Darwin) platform="macos" ;;
    Linux) platform="linux" ;;
    *) die "unsupported host OS; pass --platform explicitly" ;;
  esac
fi
[[ "$platform" == "macos" || "$platform" == "linux" ]] \
  || die "unsupported platform: $platform"

if [[ -z "$arch" ]]; then
  case "$(uname -m)" in
    arm64|aarch64) arch="aarch64" ;;
    x86_64|amd64)
      if [[ "$platform" == "linux" ]]; then arch="amd64"; else arch="x86_64"; fi
      ;;
    *) die "unsupported host architecture; pass --arch explicitly" ;;
  esac
fi
case "$platform:$arch" in
  macos:aarch64|macos:x86_64|linux:aarch64|linux:amd64) ;;
  *) die "unsupported platform/architecture: $platform/$arch" ;;
esac

[[ -d "$release_dir" ]] || die "artifact directory does not exist: $release_dir"
release_dir="$(cd "$release_dir" && pwd -P)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/chorux-verify.XXXXXX")"
dmg_mount="$tmp/dmg-mount"
dmg_attached=0
cleanup() {
  if [[ "$dmg_attached" -eq 1 ]]; then
    hdiutil detach "$dmg_mount" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

require_file() {
  local rel="$1"
  [[ -f "$release_dir/$rel" && -s "$release_dir/$rel" ]] \
    || die "missing or empty required artifact: $rel"
}

validate_archive_entries() {
  local archive="$1" list="$2" prefix="$3" entry
  tar -tzf "$archive" > "$list" || die "cannot read archive: $archive"
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    case "$entry" in
      /*|..|../*|*/..|*/../*) die "unsafe archive path in $archive: $entry" ;;
    esac
    [[ "$entry" == "${prefix%/}" || "$entry" == "$prefix"* ]] \
      || die "unexpected archive path in $archive: $entry"
  done < "$list"
}

require_archive_files() {
  local list="$1" prefix="$2" rel entry found
  shift 2
  for rel in "$@"; do
    found=0
    while IFS= read -r entry; do
      if [[ "$entry" == "$prefix$rel" ]]; then
        found=1
        break
      fi
    done < "$list"
    [[ "$found" -eq 1 ]] || die "archive is missing required file: $prefix$rel"
  done
}

checksum_file() {
  local path="$1" output
  if command -v shasum >/dev/null 2>&1; then
    output="$(shasum -a 256 "$path")"
  elif command -v sha256sum >/dev/null 2>&1; then
    output="$(sha256sum "$path")"
  else
    die "neither shasum nor sha256sum is available"
  fi
  printf '%s  %s\n' "${output%% *}" "$(basename "$path")"
}

verify_macos_app() {
  local app="$1" details assessment expected="${EXPECTED_SIGNING_IDENTITY:-}"

  [[ -f "$app/Contents/Info.plist" ]] || die "app has no Contents/Info.plist"
  [[ -x "$app/Contents/MacOS/chorux-desktop" ]] || die "app has no executable chorux-desktop"
  [[ -x "$app/Contents/MacOS/chorux-server" ]] || die "app has no executable chorux-server sidecar"
  [[ -f "$app/Contents/Resources/ui/index.html" ]] || die "app has no bundled UI"

  if [[ "$(uname -s)" == "Darwin" ]]; then
    command -v plutil >/dev/null 2>&1 || die "plutil is required on macOS"
    local bundle_version bundle_id
    bundle_version="$(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")" \
      || die "cannot read CFBundleShortVersionString"
    [[ "$bundle_version" == "$version" ]] \
      || die "app version $bundle_version does not match release version $version"
    bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist")" \
      || die "cannot read CFBundleIdentifier"
    [[ "$bundle_id" == "app.chorux.desktop" ]] || die "unexpected bundle identifier: $bundle_id"
  fi

  if [[ "$unsigned" -eq 1 ]]; then
    log "WARNING: --unsigned skips all macOS trust checks; not valid for publication"
    return
  fi

  command -v codesign >/dev/null 2>&1 || die "codesign is required for macOS verification"
  command -v spctl >/dev/null 2>&1 || die "spctl is required for macOS verification"
  command -v xcrun >/dev/null 2>&1 || die "xcrun is required for macOS verification"

  details="$(codesign -dv --verbose=4 "$app" 2>&1)" \
    || die "codesign could not read the app signature"
  [[ "$details" == *"Authority=Developer ID Application:"* ]] \
    || die "app is not signed by a Developer ID Application"
  [[ "$details" == *"flags=0x10000(runtime)"* ]] \
    || die "app signature does not enable the hardened runtime"
  if [[ -n "$expected" && "$details" != *"Authority=Developer ID Application: $expected"* ]]; then
    die "app signer does not match EXPECTED_SIGNING_IDENTITY"
  fi

  codesign --verify --deep --strict --verbose=2 "$app" >/dev/null 2>&1 \
    || die "app signature verification failed"
  xcrun stapler validate "$app" >/dev/null 2>&1 \
    || die "app has no valid stapled notarization ticket"
  assessment="$(spctl --assess --type execute --verbose=4 "$app" 2>&1)" \
    || die "Gatekeeper rejected the app"
  [[ "$assessment" == *"source=Notarized Developer ID"* ]] \
    || die "Gatekeeper did not identify a notarized Developer ID app"
}

require_file LICENSE
require_file SECURITY.md
source_archive="chorux-${version}-source.tar.gz"
require_file "$source_archive"
source_prefix="chorux-${version}/"
validate_archive_entries "$release_dir/$source_archive" "$tmp/source.list" "$source_prefix"
require_archive_files "$tmp/source.list" "$source_prefix" \
  package.json bun.lock LICENSE SECURITY.md CONTRIBUTING.md \
  .github/workflows/ci.yml scripts/verify-release.sh \
  apps/desktop/src-tauri/tauri.conf.json apps/desktop/src-tauri/Cargo.lock \
  docs/RELEASE.md docs/DETERMINISTIC-FIXTURES.md

case "$platform" in
  macos)
    app_archive="Chorux_${version}_${arch}.app.tar.gz"
    dmg="Chorux_${version}_${arch}.dmg"
    require_file "$app_archive"
    require_file "$dmg"
    validate_archive_entries "$release_dir/$app_archive" "$tmp/app.list" "Chorux.app/"
    tar -tvzf "$release_dir/$app_archive" > "$tmp/app-details.list" || die "cannot inspect app archive"
    while IFS= read -r line; do
      if [[ "$line" == l* ]]; then
        target="${line#* -> }"
        case "$target" in
          /*|..|../*|*/..|*/../*) die "unsafe symlink in app archive: $line" ;;
        esac
      fi
    done < "$tmp/app-details.list"
    mkdir -p "$tmp/extract"
    tar -xzf "$release_dir/$app_archive" -C "$tmp/extract" --no-same-owner \
      || die "cannot extract app archive"
    verify_macos_app "$tmp/extract/Chorux.app"

    command -v hdiutil >/dev/null 2>&1 || die "hdiutil is required for macOS verification"
    hdiutil imageinfo "$release_dir/$dmg" >/dev/null 2>&1 \
      || die "invalid macOS disk image: $dmg"
    mkdir -p "$dmg_mount"
    hdiutil attach -readonly -nobrowse -mountpoint "$dmg_mount" "$release_dir/$dmg" >/dev/null 2>&1 \
      || die "cannot mount macOS disk image read-only: $dmg"
    dmg_attached=1
    verify_macos_app "$dmg_mount/Chorux.app"
    hdiutil detach "$dmg_mount" >/dev/null 2>&1 \
      || die "cannot unmount macOS disk image: $dmg"
    dmg_attached=0
    if [[ "$unsigned" -eq 0 ]]; then
      command -v xcrun >/dev/null 2>&1 || die "xcrun is required for macOS verification"
      xcrun stapler validate "$release_dir/$dmg" >/dev/null 2>&1 \
        || die "DMG has no valid stapled notarization ticket"
    fi
    ;;
  linux)
    appimage="Chorux_${version}_${arch}.AppImage"
    require_file "$appimage"
    [[ -x "$release_dir/$appimage" ]] || die "AppImage is not executable: $appimage"
    log "Linux artifacts receive structural and checksum verification only"
    ;;
esac

shopt -s nullglob
count=0
for path in "$release_dir"/*; do
  [[ -f "$path" ]] || continue
  name="$(basename "$path")"
  [[ "$name" == "SHA256SUMS" ]] && continue
  checksum_file "$path"
  count=$((count + 1))
done
[[ "$count" -gt 0 ]] || die "no artifacts found to checksum"
log "verified Chorux $version for $platform/$arch; printed $count checksum(s)"
