import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Risk } from "@chorux/core";
import type { ToolDefinition } from "./index";
import { checkToolPermission, execCommand } from "./mac-automation";

const ClipboardSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("read"),
    format: z.enum(["auto", "text", "image"]).optional().default("auto")
      .describe("Read mode: auto (text first, then image if empty), text only, or image attachment"),
  }),
  z.object({
    action: z.literal("write"),
    text: z.string().max(500_000).describe("Text to copy to the macOS clipboard"),
  }),
  z.object({
    action: z.literal("clear"),
  }),
]);

async function isValidPng(path: string): Promise<boolean> {
  try {
    const file = await open(path, "r");
    try {
      const info = await file.stat();
      if (info.size < 8 || info.size > 16 * 1024 * 1024) return false;
      const header = Buffer.alloc(8);
      const read = await file.read(header, 0, header.length, 0);
      return read.bytesRead === 8 && header.toString("hex") === "89504e470d0a1a0a";
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

function buildClipboardImageJxa(outputPath: string): string {
  return `(() => {
  ObjC.import("AppKit");
  ObjC.import("Foundation");
  const pb = $.NSPasteboard.generalPasteboard;
  let pngData = pb.dataForType($.NSPasteboardTypePNG);
  if (!pngData || pngData.isNil()) {
    const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
    if (tiff && !tiff.isNil()) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (rep && !rep.isNil()) {
        pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      }
    }
  }
  if (!pngData || pngData.isNil()) return "empty";
  const ok = pngData.writeToFileAtomically($( ${JSON.stringify(outputPath)} ), true);
  return ok ? "ok" : "write_failed";
})()`;
}

async function tryReadClipboardImage(outputPath: string, cwd: string, signal: AbortSignal): Promise<boolean> {
  const pngpaste = Bun.which("pngpaste");
  if (pngpaste) {
    const res = await execCommand(pngpaste, [outputPath], { cwd, timeoutMs: 5_000, signal }).catch(() => undefined);
    if (res && res.exitCode === 0 && await isValidPng(outputPath)) return true;
    await rm(outputPath, { force: true }).catch(() => undefined);
  }
  const res = await execCommand("/usr/bin/osascript", ["-l", "JavaScript", "-e", buildClipboardImageJxa(outputPath)], {
    cwd, timeoutMs: 8_000, signal,
  }).catch(() => undefined);
  if (res && res.exitCode === 0 && res.stdout.trim() === "ok" && await isValidPng(outputPath)) {
    return true;
  }
  await rm(outputPath, { force: true }).catch(() => undefined);
  return false;
}

export const ClipboardTool: ToolDefinition<typeof ClipboardSchema> = {
  name: "Clipboard",
  description: "Read text or images from the macOS clipboard, write text to clipboard, or clear the clipboard.",
  schema: ClipboardSchema,
  risk: "reversible-write",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action === "read" ? "read-only" : "reversible-write";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    const risk: Risk = input.action === "read" ? "read-only" : "reversible-write";
    const denied = await checkToolPermission({
      toolName: "Clipboard",
      risk,
      action: input.action,
      detail: input.action === "write" ? `${input.text.length} chars` : undefined,
      approvalTitle: input.action === "clear" ? "Clear clipboard" : "Write to clipboard",
      approvalDetail: input.action === "write"
        ? `Copy ${input.text.length} character(s) to clipboard`
        : "Clear the system clipboard",
    }, ctx);
    if (denied) return denied;

    if (process.platform !== "darwin") {
      return { content: "Clipboard tool is only supported on macOS (darwin).", isError: true };
    }

    if (input.action === "read") {
      let text = "";
      if (input.format !== "image") {
        const res = await execCommand("/usr/bin/pbpaste", [], {
          cwd: ctx.cwd, timeoutMs: 5_000, signal: ctx.signal, maxBuffer: 4 * 1024 * 1024,
        });
        if (res.exitCode !== 0) {
          return { content: res.stderr.trim() || `pbpaste exited with code ${res.exitCode}`, isError: true };
        }
        text = res.stdout;
        if (input.format === "text" || text.length > 0) {
          return {
            content: text.length > 0 ? text : "Clipboard has no text content.",
            metadata: { chars: text.length, format: "text" },
          };
        }
      }

      const dir = join(ctx.attachmentsDir ?? ctx.tmpDir, "clipboard");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const imgPath = join(dir, `clipboard-${randomUUID()}.png`);
      const hasImage = await tryReadClipboardImage(imgPath, ctx.cwd, ctx.signal);
      if (hasImage) {
        await chmod(imgPath, 0o600);
        return {
          content: `Clipboard image saved to ${imgPath}`,
          attachments: [{ kind: "image", path: imgPath, mediaType: "image/png", label: "Clipboard image" }],
          metadata: { format: "image", path: imgPath },
        };
      }
      return {
        content: input.format === "image" ? "Clipboard does not contain an image." : "Clipboard is empty.",
        metadata: { format: input.format, empty: true },
      };
    }

    if (input.action === "write") {
      const res = await execCommand("/usr/bin/pbcopy", [], {
        cwd: ctx.cwd, timeoutMs: 5_000, signal: ctx.signal, stdin: input.text,
      });
      if (res.exitCode !== 0) {
        return { content: res.stderr.trim() || `pbcopy exited with code ${res.exitCode}`, isError: true };
      }
      return {
        content: `Copied ${input.text.length} character(s) to clipboard.`,
        metadata: { chars: input.text.length },
      };
    }

    const res = await execCommand("/usr/bin/pbcopy", [], {
      cwd: ctx.cwd, timeoutMs: 5_000, signal: ctx.signal, stdin: "",
    });
    if (res.exitCode !== 0) {
      return { content: res.stderr.trim() || `pbcopy clear exited with code ${res.exitCode}`, isError: true };
    }
    return { content: "Clipboard cleared." };
  },
};
