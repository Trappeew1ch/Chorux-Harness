import { z } from "zod";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { toolFailure } from "@chorux/core";
import type { ToolDefinition } from "./index";

const exec = promisify(execFile);

const FONT_CANDIDATES = [
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/System/Library/Fonts/Helvetica.ttc",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
];

export function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

export interface ExtractedFrame { path: string; time: number }

/** Extract frames with an ffmpeg timecode burn-in. Shared with the ingest pipeline. */
export async function extractFrames(opts: {
  videoPath: string;
  outDir: string;
  start: number;
  end: number;
  fps: number;
  maxFrames?: number;
  timecode?: boolean;
  signal?: AbortSignal;
}): Promise<ExtractedFrame[]> {
  const { videoPath, outDir, start } = opts;
  const maxFrames = opts.maxFrames ?? 30;
  let end = opts.end;
  let fps = opts.fps;
  if (end <= start) end = start + 3;
  const duration = end - start;
  if (duration * fps > maxFrames) fps = Math.max(0.1, maxFrames / duration);
  mkdirSync(outDir, { recursive: true });
  const font = FONT_CANDIDATES.find((f) => existsSync(f));
  const draw = opts.timecode === false || !font
    ? ""
    : `,drawtext=fontfile=${font.replace(/\\/g, "/")}:text='%{pts\\:hms}':x=14:y=14:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=6`;
  const pattern = join(outDir, "f_%03d.jpg");
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ss", String(Math.max(0, start)), "-t", String(duration + 0.05),
    "-i", videoPath,
    "-vf", `fps=${fps}${draw}`,
    "-q:v", "3", pattern,
  ];
  await exec("ffmpeg", args, { maxBuffer: 4 * 1024 * 1024, timeout: 60_000, signal: opts.signal });
  const files = readdirSync(outDir).filter((f) => f.endsWith(".jpg")).sort();
  return files.map((f, i) => ({
    path: join(outDir, f),
    time: start + i / fps,
  }));
}

const FramesInput = z.object({
  video_path: z.string().describe("Path to the video file"),
  start_sec: z.number().min(0).optional().default(0),
  end_sec: z.number().min(0).optional().describe("End time in seconds (default: start + 3)"),
  fps: z.number().min(0.1).max(30).optional().default(4),
});

export const InspectVideoFramesTool: ToolDefinition<typeof FramesInput> = {
  name: "InspectVideoFrames",
  description: "Zoom into a video moment frame by frame. Extracts frames between start_sec and end_sec, burns in a precise timecode and returns them as multimodal images (max 30 per call). Use after the contact sheet shows something suspicious.",
  schema: FramesInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    const video = resolve(ctx.cwd, input.video_path);
    if (!existsSync(video)) return { content: `Video not found: ${video}`, isError: true };
    const start = input.start_sec ?? 0;
    const end = input.end_sec ?? start + 3;
    const hash = createHash("sha1").update(`${video}:${start}:${end}:${input.fps}`).digest("hex").slice(0, 12);
    const outDir = join(ctx.tmpDir, "frames", hash);
    try {
      const frames = await extractFrames({ videoPath: video, outDir, start, end, fps: input.fps ?? 4, maxFrames: 30, signal: ctx.signal });
      if (!frames.length) return { content: `No frames extracted from ${video} between ${start}s and ${end}s.`, isError: true };
      return {
        content: `Extracted ${frames.length} frames from ${input.video_path} · ${fmtTime(start)} → ${fmtTime(end)} at ~${(input.fps ?? 4).toFixed(1)} fps:\n${frames.map((f, i) => `${i + 1}. [${fmtTime(f.time)}] ${f.path}`).join("\n")}`,
        attachments: frames.map((f) => ({ kind: "image" as const, path: f.path, mediaType: "image/jpeg", label: fmtTime(f.time) })),
        metadata: { frames: frames.map((f) => ({ path: f.path, time: f.time })) },
      };
    } catch (err) {
      if (ctx.signal.aborted) {
        return {
          content: `Frame extraction cancelled for ${input.video_path}.`,
          isError: true,
          failure: toolFailure("cancelled"),
        };
      }
      return { content: `ffmpeg frame extraction failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};

/** Probe duration/streams with ffprobe when available. */
export async function probeVideo(
  path: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ duration: number; hasAudio: boolean; width?: number; height?: number }> {
  try {
    const { stdout } = await exec("ffprobe", [
      "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path,
    ], { maxBuffer: 2 * 1024 * 1024, timeout: 15_000, signal: opts.signal });
    const data = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
    const video = data.streams?.find((s) => s.codec_type === "video");
    return {
      duration: Number(data.format?.duration ?? 0),
      hasAudio: Boolean(data.streams?.some((s) => s.codec_type === "audio")),
      width: video?.width, height: video?.height,
    };
  } catch {
    return { duration: 0, hasAudio: false };
  }
}
