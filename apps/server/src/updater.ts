import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { Storage } from "@chorux/storage";
import rootPkg from "../../../package.json";

const execFileAsync = promisify(execFile);

export const GITHUB_REPO = "Trappeew1ch/Chorux-Harness";
export const APP_VERSION = String((rootPkg as { version?: string }).version || "0.3.0");
const KV_KEY = "chorux:update-check:v1";
const CHECK_INTERVAL_MS = 30 * 60_000;
const BOOT_CHECK_MIN_AGE_MS = 5 * 60_000;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

interface GitHubRelease {
  tag_name: string;
  name?: string;
  html_url: string;
  published_at?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface UpdateInstallState {
  phase: "idle" | "checking" | "downloading" | "verifying" | "installing" | "restarting" | "error";
  percent?: number;
  message?: string;
  error?: string;
}

interface CachedReleaseInfo {
  latestVersion: string;
  releaseName: string;
  releaseUrl: string;
  publishedAt?: string;
  notes?: string;
  assetName?: string;
  assetUrl?: string;
  assetSize?: number;
  expectedSha256?: string;
  etag?: string;
  checkedAt: number;
}

export interface UpdateStatusResponse {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseName: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  notes: string | null;
  assetName: string | null;
  assetSize: number | null;
  checkedAt: number | null;
  install: UpdateInstallState;
}

export function normalizeVersion(tag: string): string {
  return tag
    .trim()
    .replace(/^bots-beta-/i, "")
    .replace(/^v/i, "")
    .replace(/[^0-9.].*$/, "");
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeVersion(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function selectReleaseAsset(
  assets: GitHubReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): GitHubReleaseAsset | undefined {
  if (platform === "darwin") {
    const patterns = arch === "arm64"
      ? [/_aarch64\.dmg$/i, /_arm64\.dmg$/i]
      : [/_x86_64\.dmg$/i, /_x64\.dmg$/i];
    for (const re of patterns) {
      const hit = assets.find((a) => re.test(a.name));
      if (hit) return hit;
    }
    return undefined;
  }
  if (platform === "win32") {
    return assets.find((a) => /_x64-setup\.exe$/i.test(a.name))
      ?? assets.find((a) => /\.exe$/i.test(a.name));
  }
  return undefined;
}

export function parseSha256Sums(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (match) map[match[2].trim()] = match[1].toLowerCase();
  }
  return map;
}

export function resolveMacTargetApp(execPath: string = process.execPath): string {
  const match = /^(.*\.app)\/Contents\/MacOS\//.exec(execPath);
  return match ? match[1] : "/Applications/Chorux.app";
}

type FetchReleaseResult =
  | { notModified: true; etag?: string }
  | { notModified: false; release: GitHubRelease; etag?: string };

async function fetchLatestRelease(
  repo = GITHUB_REPO,
  opts: { fetchFn?: typeof fetch; etag?: string; currentVersion?: string } = {},
): Promise<FetchReleaseResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const ver = opts.currentVersion ?? APP_VERSION;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": `Chorux/${ver}`,
  };
  if (opts.etag) {
    headers["if-none-match"] = opts.etag;
  }
  const latestRes = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (latestRes.status === 304) {
    return { notModified: true, etag: latestRes.headers.get("etag") ?? opts.etag };
  }
  if (latestRes.ok) {
    return {
      notModified: false,
      release: await latestRes.json() as GitHubRelease,
      etag: latestRes.headers.get("etag") ?? undefined,
    };
  }
  const listRes = await fetchFn(`https://api.github.com/repos/${repo}/releases?per_page=5`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": `Chorux/${ver}`,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!listRes.ok) {
    throw new Error(`GitHub Releases returned HTTP ${latestRes.status}`);
  }
  const list = await listRes.json() as GitHubRelease[];
  const found = list.find((r) => !r.draft);
  if (!found) throw new Error("No published releases found on GitHub.");
  return { notModified: false, release: found };
}

export class AppUpdater {
  private installState: UpdateInstallState = { phase: "idle" };
  private timer: ReturnType<typeof setInterval> | undefined;
  private bootTimer: ReturnType<typeof setTimeout> | undefined;
  private checkInFlight: Promise<UpdateStatusResponse> | null = null;
  private installInFlight: Promise<void> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly currentVersion: string;

  constructor(
    private readonly storage: Storage,
    private readonly repo = GITHUB_REPO,
    opts: { fetchFn?: typeof fetch; currentVersion?: string } = {},
  ) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.currentVersion = opts.currentVersion ?? APP_VERSION;
  }

  private cached(): CachedReleaseInfo | null {
    return this.storage.getKV<CachedReleaseInfo | null>(KV_KEY, null);
  }

  status(): UpdateStatusResponse {
    const cached = this.cached();
    const latestVersion = cached?.latestVersion ?? null;
    const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, this.currentVersion) > 0);
    return {
      currentVersion: this.currentVersion,
      latestVersion,
      updateAvailable,
      releaseName: cached?.releaseName ?? null,
      releaseUrl: cached?.releaseUrl ?? null,
      publishedAt: cached?.publishedAt ?? null,
      notes: cached?.notes ?? null,
      assetName: cached?.assetName ?? null,
      assetSize: cached?.assetSize ?? null,
      checkedAt: cached?.checkedAt ?? null,
      install: { ...this.installState },
    };
  }

  startBackgroundChecks(): void {
    const cached = this.cached();
    const ageMs = cached?.checkedAt ? Date.now() - cached.checkedAt : Infinity;
    if (ageMs >= BOOT_CHECK_MIN_AGE_MS) {
      this.bootTimer = setTimeout(() => {
        void this.checkNow().catch(() => undefined);
      }, 10_000);
      this.bootTimer.unref?.();
    }
    this.timer = setInterval(() => {
      void this.checkNow().catch(() => undefined);
    }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.timer) clearInterval(this.timer);
  }

  async checkNow(): Promise<UpdateStatusResponse> {
    if (this.checkInFlight) return this.checkInFlight;
    this.checkInFlight = (async () => {
      const prevPhase = this.installState.phase;
      if (prevPhase === "idle" || prevPhase === "error") {
        this.installState = { phase: "checking", message: "Checking GitHub Releases…" };
      }
      try {
        const existing = this.cached();
        const result = await fetchLatestRelease(this.repo, {
          fetchFn: this.fetchFn,
          etag: existing?.etag,
          currentVersion: this.currentVersion,
        });
        if (result.notModified && existing) {
          this.storage.setKV(KV_KEY, {
            ...existing,
            etag: result.etag ?? existing.etag,
            checkedAt: Date.now(),
          });
          if (this.installState.phase === "checking") {
            this.installState = { phase: "idle" };
          }
          return this.status();
        }
        if (result.notModified) {
          throw new Error("GitHub returned 304 without cached release data.");
        }
        const release = result.release;
        const latestVersion = normalizeVersion(release.tag_name) || release.tag_name;
        const assets = Array.isArray(release.assets) ? release.assets : [];
        const asset = selectReleaseAsset(assets);
        let expectedSha256: string | undefined;
        const sumsAsset = assets.find((a) => /^SHA256SUMS$/i.test(a.name));
        if (asset && sumsAsset) {
          try {
            const sumRes = await this.fetchFn(sumsAsset.browser_download_url, {
              headers: { "user-agent": `Chorux/${this.currentVersion}` },
              signal: AbortSignal.timeout(10_000),
            });
            if (sumRes.ok) {
              const sums = parseSha256Sums(await sumRes.text());
              expectedSha256 = sums[asset.name];
            }
          } catch {
            // Optional checksum file
          }
        }
        const entry: CachedReleaseInfo = {
          latestVersion,
          releaseName: release.name || `Chorux ${latestVersion}`,
          releaseUrl: release.html_url,
          publishedAt: release.published_at,
          notes: release.body,
          assetName: asset?.name,
          assetUrl: asset?.browser_download_url,
          assetSize: asset?.size,
          expectedSha256,
          etag: result.etag,
          checkedAt: Date.now(),
        };
        this.storage.setKV(KV_KEY, entry);
        if (this.installState.phase === "checking") {
          this.installState = { phase: "idle" };
        }
        return this.status();
      } catch (err) {
        if (this.installState.phase === "checking") {
          this.installState = {
            phase: "error",
            error: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      } finally {
        this.checkInFlight = null;
      }
    })();
    return this.checkInFlight;
  }

  startInstall(): UpdateStatusResponse {
    if (this.installInFlight) return this.status();
    this.installState = { phase: "downloading", percent: 0, message: "Starting download…" };
    this.installInFlight = this.runInstall()
      .catch((err) => {
        this.installState = {
          phase: "error",
          error: err instanceof Error ? err.message : String(err),
        };
      })
      .finally(() => {
        this.installInFlight = null;
      });
    return this.status();
  }

  private async runInstall(): Promise<void> {
    let cached = this.cached();
    if (!cached?.assetUrl || compareSemver(cached.latestVersion, this.currentVersion) <= 0) {
      await this.checkNow();
      cached = this.cached();
    }
    if (!cached || compareSemver(cached.latestVersion, this.currentVersion) <= 0) {
      this.installState = { phase: "idle", message: "Already up to date." };
      return;
    }
    if (!cached.assetUrl || !cached.assetName) {
      throw new Error(`No ${process.platform}/${process.arch} installer attached to v${cached.latestVersion}.`);
    }

    const workDir = join(tmpdir(), `chorux-update-${cached.latestVersion}`);
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    const filePath = join(workDir, cached.assetName);

    this.installState = { phase: "downloading", percent: 0, message: `Downloading ${cached.assetName}…` };
    const res = await this.fetchFn(cached.assetUrl, {
      headers: { "user-agent": `Chorux/${this.currentVersion}` },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed with HTTP ${res.status}`);
    }

    const totalBytes = Number(res.headers.get("content-length")) || cached.assetSize || 0;
    let receivedBytes = 0;
    const hash = createHash("sha256");
    const reader = res.body.getReader();
    const nodeStream = new Readable({
      read() {
        reader.read().then(({ done, value }) => {
          if (done) {
            this.push(null);
            return;
          }
          if (value) {
            receivedBytes += value.byteLength;
            hash.update(value);
            if (totalBytes > 0) {
              this.emit("progress", Math.min(99, Math.round((receivedBytes / totalBytes) * 100)));
            }
            this.push(Buffer.from(value));
          }
        }).catch((err) => this.destroy(err instanceof Error ? err : new Error(String(err))));
      },
    });
    nodeStream.on("progress", (percent: number) => {
      if (this.installState.phase === "downloading") {
        this.installState = {
          phase: "downloading",
          percent,
          message: `Downloading ${cached!.assetName} (${percent}%)…`,
        };
      }
    });
    await pipeline(nodeStream, createWriteStream(filePath));

    this.installState = { phase: "verifying", percent: 100, message: "Verifying checksum…" };
    if (cached.expectedSha256) {
      const actual = hash.digest("hex").toLowerCase();
      if (actual !== cached.expectedSha256.toLowerCase()) {
        throw new Error("Checksum verification failed for downloaded installer.");
      }
    }

    if (process.platform === "darwin") {
      await this.installMacDmg(filePath, workDir);
      return;
    }
    if (process.platform === "win32") {
      this.installState = { phase: "installing", message: "Launching Windows installer…" };
      const child = spawn(filePath, [], { detached: true, stdio: "ignore" });
      child.unref();
      this.installState = { phase: "idle", message: "Installer launched — follow setup prompts to complete update." };
      return;
    }

    throw new Error(`Automatic install is not supported on ${process.platform}. Open release page manually.`);
  }

  private async installMacDmg(dmgPath: string, workDir: string): Promise<void> {
    this.installState = { phase: "installing", message: "Mounting installer image…" };
    const mountDir = join(workDir, "mnt");
    mkdirSync(mountDir, { recursive: true });
    const targetApp = resolveMacTargetApp();
    let writableApps = true;
    try {
      accessSync(existsSync(targetApp) ? targetApp : "/Applications", constants.W_OK);
    } catch {
      writableApps = false;
    }

    if (!writableApps) {
      await execFileAsync("open", [dmgPath]);
      this.installState = { phase: "idle", message: "Opened DMG installer — drag Chorux.app to Applications." };
      return;
    }

    await execFileAsync("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath]);
    const stagedApp = `${targetApp}.new`;
    try {
      const sourceApp = join(mountDir, "Chorux.app");
      if (!existsSync(sourceApp)) {
        throw new Error("Chorux.app not found inside downloaded DMG.");
      }
      this.installState = { phase: "installing", message: "Copying Chorux.app to /Applications…" };
      rmSync(stagedApp, { recursive: true, force: true });
      await execFileAsync("/usr/bin/ditto", [sourceApp, stagedApp]);
    } finally {
      await execFileAsync("/usr/bin/hdiutil", ["detach", mountDir, "-force"]).catch(() => undefined);
    }

    this.installState = { phase: "restarting", message: "Restarting Chorux to finish update…" };
    const swapScript = [
      "sleep 1",
      "pkill -x chorux-desktop 2>/dev/null || true",
      "pkill -x chorux-server 2>/dev/null || true",
      "pkill -x chorux-ax-helper 2>/dev/null || true",
      "sleep 1",
      `rm -rf "${targetApp}"`,
      `mv "${stagedApp}" "${targetApp}"`,
      `xattr -dr com.apple.quarantine "${targetApp}" 2>/dev/null || true`,
      `rm -rf "${workDir}"`,
      `open -a "${targetApp}"`,
    ].join(" && ");
    const child = spawn("/bin/sh", ["-c", swapScript], { detached: true, stdio: "ignore" });
    child.unref();
  }
}
