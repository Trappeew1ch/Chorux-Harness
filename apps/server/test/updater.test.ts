import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  AppUpdater,
  compareSemver,
  normalizeVersion,
  parseSha256Sums,
  resolveMacTargetApp,
  selectReleaseAsset,
} from "../src/updater";

describe("app updater helpers", () => {
  test("normalizeVersion and compareSemver handle v-prefixes and bots-beta tags", () => {
    expect(normalizeVersion("v0.3.1")).toBe("0.3.1");
    expect(normalizeVersion("bots-beta-0.2.7")).toBe("0.2.7");
    expect(compareSemver("0.3.1", "0.3.0")).toBe(1);
    expect(compareSemver("0.3.0", "0.3.0")).toBe(0);
    expect(compareSemver("0.2.7", "0.3.0")).toBe(-1);
    expect(compareSemver("0.10.0", "0.3.9")).toBe(1);
  });

  test("selectReleaseAsset matches macOS Apple Silicon, Intel, and Windows installers", () => {
    const assets = [
      { name: "chorux-0.3.1-source.tar.gz", browser_download_url: "https://example.com/src.tar.gz" },
      { name: "Chorux_0.3.1_aarch64.dmg", browser_download_url: "https://example.com/mac-arm.dmg" },
      { name: "Chorux_0.3.1_x86_64.dmg", browser_download_url: "https://example.com/mac-x64.dmg" },
      { name: "Chorux_0.3.1_x64-setup.exe", browser_download_url: "https://example.com/win.exe" },
    ];
    expect(selectReleaseAsset(assets, "darwin", "arm64")?.name).toBe("Chorux_0.3.1_aarch64.dmg");
    expect(selectReleaseAsset(assets, "darwin", "x64")?.name).toBe("Chorux_0.3.1_x86_64.dmg");
    expect(selectReleaseAsset(assets, "win32", "x64")?.name).toBe("Chorux_0.3.1_x64-setup.exe");
  });

  test("parseSha256Sums extracts file checksums", () => {
    const text = [
      "66b36e503b5382767af1e83f2f4ebf22c0f78e55b0721882e9b3d5ca0d005aa0  Chorux_0.3.0_aarch64.dmg",
      "d85b9461cebb07b41397c43bb8c71c21b3150ff1190b3c2d6721ddf68cc65a4a *Chorux_0.3.0_x64-setup.exe",
    ].join("\n");
    const parsed = parseSha256Sums(text);
    expect(parsed["Chorux_0.3.0_aarch64.dmg"]).toBe("66b36e503b5382767af1e83f2f4ebf22c0f78e55b0721882e9b3d5ca0d005aa0");
    expect(parsed["Chorux_0.3.0_x64-setup.exe"]).toBe("d85b9461cebb07b41397c43bb8c71c21b3150ff1190b3c2d6721ddf68cc65a4a");
  });

  test("resolveMacTargetApp derives bundle path from execPath or falls back to /Applications/Chorux.app", () => {
    expect(resolveMacTargetApp("/Applications/Chorux.app/Contents/MacOS/chorux-server")).toBe("/Applications/Chorux.app");
    expect(resolveMacTargetApp("/Users/alice/Apps/Chorux.app/Contents/MacOS/chorux-server")).toBe("/Users/alice/Apps/Chorux.app");
    expect(resolveMacTargetApp("/usr/local/bin/bun")).toBe("/Applications/Chorux.app");
  });

  test("AppUpdater.checkNow detects newer GitHub release, stores ETag, and preserves cache on 304", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chorux-updater-test-"));
    const storage = new Storage(join(dir, "upd.db"));
    const seenIfNoneMatch: Array<string | null> = [];
    let callCount = 0;

    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get("if-none-match"));
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            tag_name: "v0.6.0",
            name: "Chorux 0.6.0",
            html_url: "https://github.com/Trappeew1ch/Chorux-Harness/releases/tag/v0.6.0",
            body: "### Highlights\n- Voice SkyDive",
            assets: [
              {
                name: process.platform === "darwin"
                  ? (process.arch === "arm64" ? "Chorux_0.6.0_aarch64.dmg" : "Chorux_0.6.0_x86_64.dmg")
                  : "Chorux_0.6.0_x64-setup.exe",
                browser_download_url: "https://example.com/chorux.dmg",
                size: 54_200_000,
              },
            ],
          }),
          { status: 200, headers: { etag: '"abc123"' } },
        );
      }
      return new Response(null, { status: 304, headers: { etag: '"abc123"' } });
    }) as unknown as typeof fetch;

    try {
      const updater = new AppUpdater(storage, "Trappeew1ch/Chorux-Harness", {
        fetchFn: fakeFetch,
        currentVersion: "0.5.1",
      });
      const first = await updater.checkNow();
      expect(first.updateAvailable).toBe(true);
      expect(first.latestVersion).toBe("0.6.0");
      expect(first.assetSize).toBe(54_200_000);
      expect(seenIfNoneMatch[0]).toBeNull();

      const second = await updater.checkNow();
      expect(seenIfNoneMatch[1]).toBe('"abc123"');
      expect(second.updateAvailable).toBe(true);
      expect(second.latestVersion).toBe("0.6.0");
      expect(second.install.phase).toBe("idle");
      updater.dispose();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
