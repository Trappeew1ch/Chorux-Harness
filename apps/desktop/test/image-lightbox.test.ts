import { describe, expect, test } from "bun:test";
import { resolveLightboxFallback } from "../src/ImageLightbox";

describe("resolveLightboxFallback", () => {
  test("prefers an explicit fallbackSrc when provided", () => {
    const fallback = resolveLightboxFallback({
      src: "/api/attachment?path=%2Ftmp%2Fshot.png",
      fallbackSrc: "/api/file/raw?path=%2Ftmp%2Fshot.png&session=ses_custom",
      path: "/tmp/shot.png",
    }, "ses_other");

    expect(fallback).toBe("/api/file/raw?path=%2Ftmp%2Fshot.png&session=ses_custom");
  });

  test("builds a /api/file/raw fallback with sessionId for local paths", () => {
    const path = "/Users/bogdandrukovskij/Documents/Chorux/bogduw-threads/gpu-hours.png";
    const fallback = resolveLightboxFallback({
      src: `/api/attachment?path=${encodeURIComponent(path)}`,
      path,
    }, "ses_123");

    expect(fallback).toBe(`/api/file/raw?path=${encodeURIComponent(path)}&session=ses_123`);
  });

  test("builds a /api/file/raw fallback without session when sessionId is omitted", () => {
    const path = "/Users/bogdandrukovskij/Documents/Chorux/bogduw-threads/gpu-hours.png";
    const fallback = resolveLightboxFallback({
      src: `/api/attachment?path=${encodeURIComponent(path)}`,
      path,
    });

    expect(fallback).toBe(`/api/file/raw?path=${encodeURIComponent(path)}`);
  });

  test("does not create a local fallback for remote http(s) or data URLs", () => {
    expect(resolveLightboxFallback({
      src: "https://example.com/image.png",
      path: "https://example.com/image.png",
    }, "ses_123")).toBeUndefined();

    expect(resolveLightboxFallback({
      src: "http://example.com/image.png",
      path: "http://example.com/image.png",
    }, "ses_123")).toBeUndefined();

    expect(resolveLightboxFallback({
      src: "data:image/png;base64,abc",
      path: "data:image/png;base64,abc",
    }, "ses_123")).toBeUndefined();
  });

  test("returns undefined when image or path is missing", () => {
    expect(resolveLightboxFallback(undefined, "ses_123")).toBeUndefined();
    expect(resolveLightboxFallback({ src: "/api/attachment?path=x" }, "ses_123")).toBeUndefined();
  });
});
