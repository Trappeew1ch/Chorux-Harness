import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeVideo, extractSignatures, folderAttachment, mapFolder, prepareImage, textAttachment } from "../src/index";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chorux-ingest-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("Folder attachment", () => {
  test("maps tree, signatures and configs without dumping file contents", () => {
    const project = join(dir, "proj");
    mkdirSync(join(project, "src/auth"), { recursive: true });
    mkdirSync(join(project, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(project, ".gitignore"), "node_modules\n");
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo", scripts: { dev: "vite", test: "vitest" }, dependencies: { react: "^19" } }));
    writeFileSync(join(project, "src/auth/login.ts"), "export interface Credentials { email: string }\nexport async function login(c: Credentials) { return c; }\nexport class AuthService {}\n");
    writeFileSync(join(project, "src/routes.ts"), "app.get('/health', () => 'ok');\nrouter.post('/login', handler);\n");
    writeFileSync(join(project, "node_modules/pkg/index.js"), "function ignored() {}");

    const map = mapFolder(project);
    expect(map.totalFiles).toBeGreaterThanOrEqual(3);
    expect(map.map).toContain("src/");
    expect(map.map).toContain("login");
    expect(map.map).toContain("AuthService");
    expect(map.map).toContain("route /health");
    expect(map.map).toContain("demo");
    expect(map.map).not.toContain("node_modules/pkg");
    expect(map.map.length).toBeLessThan(120_000);

    const attachment = folderAttachment(project);
    expect(attachment.kind).toBe("folder");
    expect(attachment.name).toContain("files");
    expect(String(attachment.meta?.folderMap)).toContain("Signatures");
  });

  test("signature extraction handles py/rust/go", () => {
    expect(extractSignatures("def main():\n  pass\nclass Engine:\n  pass\n")).toContain("main");
    expect(extractSignatures("pub fn run() {}\npub struct State {}\n")).toContain("run");
    expect(extractSignatures("func Serve() {}\ntype User struct {}\n")).toContain("Serve");
  });
});

describe("Text attachments", () => {
  test("long pasted text becomes a file-backed chip", () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i} stack trace`).join("\n");
    const a = textAttachment(text, "pasted-stacktrace", join(dir, "attachments"));
    expect(a.kind).toBe("text");
    expect(a.name).toContain("300 lines");
    expect(a.path && existsSync(a.path)).toBe(true);
  });
});

describe("Image preparation", () => {
  test("large images are downscaled for vision", async () => {
    const src = join(dir, "big.png");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=purple:s=2400x1600:d=1", "-frames:v", "1", src]);
    const out = await prepareImage(src, join(dir, "out"), 1568);
    expect(out.path).toContain("out");
    expect(existsSync(out.path)).toBe(true);
  }, 30_000);
});

describe("Video pipeline", () => {
  test("extracts timecoded frames and a contact sheet", async () => {
    const video = join(dir, "clip.mp4");
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "mpeg4", "-q:v", "5", "-c:a", "aac", "-shortest", video,
    ]);
    const analysis = await analyzeVideo(video, { tmpRoot: join(dir, "tmp"), maxFrames: 6, uniformFps: 2 });
    expect(analysis.duration).toBeGreaterThan(1.5);
    expect(analysis.frames.length).toBeGreaterThan(0);
    expect(analysis.frames.length).toBeLessThanOrEqual(6);
    expect(existsSync(analysis.frames[0].path)).toBe(true);
    expect(analysis.summary).toContain("Frames extracted");
    expect(analysis.summary).toContain("InspectVideoFrames");
    expect(analysis.hasAudio).toBe(true);
    if (analysis.contactSheet) expect(existsSync(analysis.contactSheet)).toBe(true);
  }, 60_000);
});
