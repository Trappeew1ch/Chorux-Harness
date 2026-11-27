import { stat } from "node:fs/promises";
import { z } from "zod";
import { resolvePath, type ToolDefinition } from "./index";

const inputSchema = z.object({
  path: z.string().trim().min(1).optional().describe("Absolute or project-relative path to a file"),
  url: z.url({ protocol: /^https?$/ }).optional().describe("HTTP or HTTPS URL to present"),
}).refine(({ path, url }) => Boolean(path) !== Boolean(url), "Provide exactly one file path or URL.");

export const ShowInCanvasTool: ToolDefinition<typeof inputSchema> = {
  name: "ShowInCanvas",
  description: "Open a website or local artifact such as an HTML document, spreadsheet, PDF, image, or video in a Canvas preview tab.",
  schema: inputSchema,
  risk: "read-only",
  concurrency: "serial",
  async execute({ path, url }, ctx) {
    if (url) {
      ctx.emit({ type: "preview.open", sessionId: ctx.sessionId, kind: "url", url, live: false });
      return { content: `Opened in Canvas: ${url}` };
    }
    if (!path) return { content: "Provide a file path or URL.", isError: true };
    const file = resolvePath(ctx, path);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) return { content: "File not found.", isError: true };
    ctx.emit({ type: "preview.file", sessionId: ctx.sessionId, path: file });
    return { content: `Opened in Canvas: ${file}`, metadata: { path: file } };
  },
};
