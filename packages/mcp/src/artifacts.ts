import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isJsonObject } from "./errors";
import type { McpCallToolResult } from "./types";

export interface McpArtifact {
  kind: "image" | "audio" | "pdf" | "text" | "video";
  path: string;
  mediaType?: string;
  label?: string;
}

const formats = {
  "image/png": ["image", ".png"],
  "image/jpeg": ["image", ".jpg"],
  "image/gif": ["image", ".gif"],
  "image/webp": ["image", ".webp"],
  "image/avif": ["image", ".avif"],
  "image/svg+xml": ["image", ".svg"],
  "video/mp4": ["video", ".mp4"],
  "video/webm": ["video", ".webm"],
  "video/quicktime": ["video", ".mov"],
  "audio/mpeg": ["audio", ".mp3"],
  "audio/wav": ["audio", ".wav"],
  "audio/mp4": ["audio", ".m4a"],
  "audio/ogg": ["audio", ".ogg"],
  "application/pdf": ["pdf", ".pdf"],
  "text/plain": ["text", ".txt"],
  "text/markdown": ["text", ".md"],
  "text/csv": ["text", ".csv"],
  "text/tab-separated-values": ["text", ".tsv"],
  "application/json": ["text", ".json"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["text", ".xlsx"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["text", ".docx"],
} as const;

const typeByExtension = new Map<string, string>(Object.entries(formats).map(([type, [, ext]]) => [ext, type]));
typeByExtension.set(".jpeg", "image/jpeg");

function descriptor(uri: string, type?: unknown, label?: unknown): McpArtifact | undefined {
  let url: URL;
  try { url = new URL(uri); } catch { return undefined; }
  if (!["https:", "http:", "file:"].includes(url.protocol) || url.username || url.password || (url.protocol === "file:" && url.hostname && url.hostname !== "localhost")) return undefined;
  const supplied = typeof type === "string" ? type.toLowerCase().split(";", 1)[0] : "";
  const mediaType = Object.hasOwn(formats, supplied) ? supplied : typeByExtension.get(extname(url.pathname).toLowerCase());
  if (!mediaType) return undefined;
  return { kind: formats[mediaType as keyof typeof formats][0], path: url.href, mediaType,
    ...(typeof label === "string" && label.trim() ? { label: label.slice(0, 120) } : {}) };
}

export async function collectMcpArtifacts(result: McpCallToolResult, directory?: string): Promise<{
  attachments: McpArtifact[];
  previews: Map<number, McpArtifact>;
}> {
  const attachments = new Map<string, McpArtifact>();
  const previews = new Map<number, McpArtifact>();
  let available = 32 * 1024 * 1024;
  const add = (file?: McpArtifact) => {
    if (!file || attachments.size >= 24) return;
    const previous = attachments.get(file.path);
    attachments.set(file.path, { ...file, label: file.label ?? previous?.label });
  };
  const store = async (base64: string, type: string, name?: string) => {
    if (!directory || attachments.size >= 24 || !base64 || base64.length > Math.min(32 * 1024 * 1024, available * 4 / 3 + 4)) return undefined;
    const mediaType = type.toLowerCase().split(";", 1)[0];
    if (!Object.hasOwn(formats, mediaType) || !/^[a-z0-9+/]*={0,2}$/i.test(base64)) return undefined;
    const [kind, extension] = formats[mediaType as keyof typeof formats];
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length || bytes.length > available || bytes.length > 24 * 1024 * 1024) return undefined;
    available -= bytes.length;
    const safe = (name ? basename(name.replace(/\\/g, "/"), extname(name)) : kind).replace(/[^\p{L}\p{N}_. -]/gu, "_").slice(0, 85);
    const output = join(directory, "mcp", createHash("sha256").update(bytes).digest("hex"));
    const label = `${safe.replace(/^\.+/, "") || kind}${extension}`;
    const path = join(output, label);
    try {
      await mkdir(output, { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      return { kind, path, label, mediaType } satisfies McpArtifact;
    } catch { return undefined; }
  };

  let nodes = 0;
  function inspect(value: unknown, depth = 0) {
    if (++nodes > 400 || depth > 8 || attachments.size >= 24 || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 60)) inspect(item, depth + 1);
    } else if (isJsonObject(value)) {
      const url = value.url ?? value.uri;
      if (typeof url === "string") add(descriptor(url, value.mimeType ?? value.content_type, value.file_name ?? value.name));
      for (const item of Object.values(value).slice(0, 60)) inspect(item, depth + 1);
    } else if (typeof value === "string" && /^https?:\/\//i.test(value) && !/\s/u.test(value)) {
      add(descriptor(value));
    }
  }

  for (const [index, block] of result.content.entries()) {
    if (attachments.size >= 24) break;
    let file: McpArtifact | undefined;
    if ((block.type === "image" || block.type === "audio") && typeof block.data === "string" && typeof block.mimeType === "string") {
      file = await store(block.data, block.mimeType);
    } else if (block.type === "resource" && "resource" in block && isJsonObject(block.resource)) {
      const resource = block.resource;
      const name = typeof resource.name === "string" ? resource.name : undefined;
      if (typeof resource.blob === "string" && typeof resource.mimeType === "string") {
        file = await store(resource.blob, resource.mimeType, name);
      } else if (typeof resource.text === "string" && name && typeof resource.mimeType === "string" && resource.text.length <= 1_000_000) {
        file = await store(Buffer.from(resource.text).toString("base64"), resource.mimeType, name);
      } else if (typeof resource.uri === "string") file = descriptor(resource.uri, resource.mimeType, name);
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      file = descriptor(block.uri, block.mimeType, block.name);
    } else if (block.type === "text" && typeof block.text === "string" && block.text.length < 100_000 && /^[\s]*[{[]/.test(block.text)) {
      try { inspect(JSON.parse(block.text)); } catch { /* ordinary text */ }
    }
    if (file) {
      add(file);
      previews.set(index, file);
    }
  }
  inspect(result.structuredContent);
  return { attachments: [...attachments.values()], previews };
}
