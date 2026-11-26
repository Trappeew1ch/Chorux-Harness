import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, open, realpath, rm, stat, chmod } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { ToolContext, ToolDefinition } from "./index";

const exec = promisify(execFile);
const inputSchema = z.object({
  target: z.enum(["browser", "screen"]).optional().describe("Browser viewport (default) or the main macOS display."),
  url: z.string().max(4096).optional().describe("HTTP or HTTPS URL for a browser screenshot, including localhost."),
  file_path: z.string().max(4096).optional().describe("Path to a local HTML file for a browser screenshot."),
  width: z.number().int().min(320).max(2560).optional().describe("Browser viewport width. Defaults to 1440."),
  height: z.number().int().min(240).max(1800).optional().describe("Browser viewport height. Defaults to 1000."),
  wait_ms: z.number().int().min(0).max(10_000).optional().describe("Optional time for browser rendering and animations."),
});

export async function screenshotBrowser(): Promise<string | undefined> {
  const macNames = [["Google Chrome", "Google Chrome"], ["Chromium", "Chromium"], ["Microsoft Edge", "Microsoft Edge"]];
  const macBrowsers = process.platform === "darwin"
    ? ["/Applications", join(homedir(), "Applications")].flatMap((directory) =>
      macNames.map(([app, binary]) => join(directory, `${app}.app`, "Contents", "MacOS", binary)))
    : [];
  const candidates = [process.env.CHORUX_BROWSER_EXECUTABLE, ...macBrowsers,
    ...["google-chrome", "chromium", "chromium-browser", "msedge"].map((name) => Bun.which(name))];
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue;
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
}

async function browserTarget(input: z.infer<typeof inputSchema>, ctx: ToolContext): Promise<URL> {
  if (Boolean(input.url) === Boolean(input.file_path)) throw new Error("Provide one URL or HTML file.");
  if (input.file_path) {
    const file = await realpath(resolve(ctx.cwd, input.file_path.replace(/^~(?=\/)/, homedir())));
    const root = await realpath(ctx.cwd);
    const fromRoot = relative(root, file);
    if (ctx.permissions.mode !== "yolo" && (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))) {
      throw new Error("Screenshots of HTML files outside the workspace require Full access.");
    }
    if (!/\.html?$/i.test(file) || !(await stat(file)).isFile()) throw new Error("Choose an HTML file.");
    return pathToFileURL(file);
  }
  const url = new URL(input.url!);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS URL without credentials in the address.");
  }
  return url;
}

export async function screenCaptureAllowed(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const { dlopen } = await import("bun:ffi");
  const core = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
    CGPreflightScreenCaptureAccess: { args: [], returns: "bool" },
  });
  try { return core.symbols.CGPreflightScreenCaptureAccess(); }
  finally { core.close(); }
}

async function checkPng(path: string) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (info.size > 8 * 1024 * 1024) throw new Error("The screenshot is too large. Try a smaller browser viewport.");
    const header = Buffer.alloc(8);
    const read = await file.read(header, 0, header.length, 0);
    if (read.bytesRead !== 8 || header.toString("hex") !== "89504e470d0a1a0a") {
      throw new Error("The screenshot command did not produce a PNG image.");
    }
  } finally { await file.close(); }
}

export const ScreenshotTool: ToolDefinition<typeof inputSchema> = {
  name: "Screenshot",
  description: "Take a screenshot of a website, localhost dev server, local HTML file, or the main macOS screen. "
    + "Use for visual QA instead of running a browser or screencapture through Bash. Browser uses a fresh profile. "
    + "Returns an image the agent can see and the user can open.",
  schema: inputSchema,
  risk: "read-only",
  concurrency: "serial",
  async execute(input, ctx) {
    const screen = input.target === "screen";
    if (screen && (input.url || input.file_path)) throw new Error("Screen capture does not take a URL or a file.");
    const browser = screen ? undefined : await screenshotBrowser();
    if (!screen && !browser) throw new Error("Install Chrome, Chromium or Edge for browser screenshots.");
    const url = screen ? undefined : await browserTarget(input, ctx);
    if (screen && !await screenCaptureAllowed().catch(() => false)) {
      throw new Error(process.platform === "darwin"
        ? "Screen capture needs permission. Open Settings → Safety → Screen Recording and grant access to Chorux."
        : "Main-display screenshots are available on macOS.");
    }
    const dir = join(ctx.attachmentsDir ?? ctx.tmpDir, "screenshots");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const output = join(dir, `screenshot-${randomUUID()}.png`);
    const options = {
      timeout: 30_000, signal: ctx.signal, maxBuffer: 128 * 1024,
      env: { HOME: homedir(), PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: process.env.LANG },
    };
    let profile: string | undefined;
    try {
      if (screen) {
        await exec("/usr/sbin/screencapture", ["-x", "-m", "-t", "png", output], options);
      } else if (browser && url) {
        profile = await mkdtemp(join(tmpdir(), "chorux-chrome-"));
        await exec(browser, [
          "--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
          `--user-data-dir=${profile}`, `--screenshot=${output}`, `--window-size=${input.width ?? 1440},${input.height ?? 1000}`,
          "--timeout=11000", ...(input.wait_ms ? [`--virtual-time-budget=${input.wait_ms}`] : []), url.href,
        ], options);
      }
      if (process.platform === "darwin" && (await stat(output)).size > 8 * 1024 * 1024) {
        await exec("/usr/bin/sips", ["-Z", "1440", output], options);
      }
      await checkPng(output);
      await chmod(output, 0o600);
      return {
        content: `Screenshot saved at ${output}`,
        attachments: [{ kind: "image", path: output, mediaType: "image/png", label: screen ? "Main display" : "Browser screenshot" }],
      };
    } catch (error) {
      await rm(output, { force: true }).catch(() => undefined);
      if (ctx.signal.aborted) throw error;
      const commandError = error as { code?: string; killed?: boolean };
      if (commandError.killed) throw new Error("The screenshot timed out.");
      if (commandError.code === "ENOENT") throw new Error("No screenshot was created. Verify that the page or screen is available.");
      if (typeof commandError.code === "number") throw new Error(`${screen ? "Screen capture" : "The browser"} exited with code ${commandError.code}.`);
      throw error;
    } finally {
      if (profile) await rm(profile, { force: true, recursive: true, maxRetries: 3 }).catch(() => undefined);
    }
  },
};
