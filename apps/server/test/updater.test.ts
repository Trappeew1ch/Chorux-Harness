import { describe, expect, test } from "bun:test";
import { compareSemver, normalizeVersion, parseSha256Sums, selectReleaseAsset } from "../src/updater";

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
});
