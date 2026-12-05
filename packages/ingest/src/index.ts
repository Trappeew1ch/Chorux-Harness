import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { id, type Attachment } from "@chorux/core";
import {
  MAX_VOICE_AUDIO_BYTES,
  analyzeWavPcm16,
  isLikelyWhisperHallucination,
  isWavSilent,
  type WavPcmMetrics,
} from "@chorux/core/voice-guard";
import { walkFiles, probeVideo, fmtTime } from "@chorux/tools";

const exec = promisify(execFile);

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".rb", ".java", ".kt", ".swift", ".php", ".cs", ".cpp", ".c", ".h", ".vue", ".svelte"]);

/* ------------------------------------------------------------------ */
/* Folder attachment                                                   */
/* ------------------------------------------------------------------ */

export interface FileSignature { path: string; lines: number; signatures: string[] }
export interface FolderMap {
  id: string;
  name: string;
  path: string;
  totalFiles: number;
  totalLines: number;
  tree: string;
  files: FileSignature[];
  configs: Array<{ path: string; summary: string }>;
  map: string;
}

const SIGNATURE_PATTERNS: Array<{ re: RegExp; label?: string }> = [
  { re: /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*export\s+(?:default\s+)?class\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*export\s+(?:interface|type|enum)\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*class\s+([A-Za-z0-9_$]+)/gm },
  { re: /^\s*(?:app|router|server)\.(?:get|post|put|patch|delete)\(\s*["'`]([^"'`]+)/gm, label: "route" },
  { re: /^\s*def\s+([A-Za-z0-9_]+)\s*\(/gm },
  { re: /^\s*class\s+([A-Za-z0-9_]+)(?:\(|:)/gm },
  { re: /^\s*pub\s+(?:async\s+)?fn\s+([A-Za-z0-9_]+)/gm },
  { re: /^\s*pub\s+(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/gm },
  { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)/gm },
  { re: /^\s*type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)/gm },
];

export function extractSignatures(text: string, max = 40): string[] {
  const found = new Set<string>();
  for (const { re, label } of SIGNATURE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) && found.size < max) {
      found.add(label ? `${label} ${m[1]}` : m[1]);
    }
  }
  return [...found].slice(0, max);
}

function renderTree(paths: string[], maxEntries = 220): string {
  const entries = paths.slice(0, maxEntries).map((p) => p.split("/"));
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const parts of entries) {
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      lines.push(`${"  ".repeat(i)}${parts[i]}${i < parts.length - 1 ? "/" : ""}`);
    }
  }
  if (paths.length > maxEntries) lines.push(`… ${paths.length - maxEntries} more files`);
  return lines.join("\n");
}

function configSummary(cwd: string, relPath: string): string | null {
  const abs = join(cwd, relPath);
  try {
    if (/package\.json$/.test(relPath)) {
      const pkg = JSON.parse(readFileSync(abs, "utf8")) as { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).slice(0, 30);
      return `package ${pkg.name ?? "(unnamed)"} · scripts: ${Object.keys(pkg.scripts ?? {}).join(", ") || "none"} · deps: ${deps.join(", ") || "none"}`;
    }
    if (/Cargo\.toml$/.test(relPath)) return readFileSync(abs, "utf8").slice(0, 1200);
    if (/tsconfig|jsconfig|vite\.config|next\.config|tailwind\.config|pyproject|requirements|go\.mod/.test(relPath)) {
      return readFileSync(abs, "utf8").slice(0, 1200);
    }
  } catch { /* unreadable */ }
  return null;
}

export function mapFolder(folderPath: string, opts: { maxFiles?: number; maxSignatures?: number } = {}): FolderMap {
  const abs = folderPath;
  const all = walkFiles(abs, { limit: opts.maxFiles ?? 3000 });
  const rels = all.map((f) => relative(abs, f)).sort();
  const signatures: FileSignature[] = [];
  let totalLines = 0;
  for (const rel of rels) {
    if (rel.includes("node_modules/") || rel.startsWith(".git/")) continue;
    const file = join(abs, rel);
    let st;
    try { st = statSync(file); } catch { continue; }
    if (st.size > 1_500_000) continue;
    let lines = 0;
    try { lines = Math.max(0, readFileSync(file, "utf8").split("\n").length - 1); } catch { /* binary */ }
    totalLines += lines;
    if (CODE_EXT.has(extname(rel).toLowerCase())) {
      try {
        const text = readFileSync(file, "utf8").slice(0, 200_000);
        const sig = extractSignatures(text, opts.maxSignatures ?? 40);
        if (sig.length) signatures.push({ path: rel, lines, signatures: sig });
      } catch { /* unreadable */ }
    }
  }
  const configFiles = rels.filter((r) => /(^|\/)(package\.json|Cargo\.toml|tsconfig\.json|vite\.config\.[tj]s|next\.config\.[tj]s|pyproject\.toml|requirements\.txt|go\.mod)$/.test(r)).slice(0, 6);
  const configs = configFiles.map((p) => ({ path: p, summary: configSummary(abs, p) ?? "" })).filter((c) => c.summary);

  const mapLines = [
    `Folder: ${basename(abs)} (${rels.length} files, ~${totalLines.toLocaleString()} lines)`,
    ``,
    `## Tree`,
    renderTree(rels),
    ``,
    `## Signatures`,
    ...signatures.slice(0, 40).map((s) => `${s.path} (${s.lines} lines): ${s.signatures.slice(0, 16).join(", ")}`),
    configs.length ? `\n## Configs\n${configs.map((c) => `### ${c.path}\n${c.summary}`).join("\n")}` : "",
  ].filter(Boolean);

  return {
    id: id("folder"), name: basename(abs), path: abs,
    totalFiles: rels.length, totalLines, tree: renderTree(rels),
    files: signatures, configs, map: mapLines.join("\n").slice(0, 120_000),
  };
}

export function folderAttachment(folderPath: string): Attachment {
  const map = mapFolder(folderPath);
  return {
    id: map.id, kind: "folder", name: `${map.name} (${map.totalFiles} files, ${Math.round(map.totalLines / 100) / 10}K lines)`,
    path: folderPath, meta: { folderMap: map.map, totalFiles: map.totalFiles, totalLines: map.totalLines, tree: map.tree },
  };
}

/* ------------------------------------------------------------------ */
/* Text / image attachments                                            */
/* ------------------------------------------------------------------ */

export function textAttachment(text: string, name = "pasted-text", dir?: string): Attachment {
  const idValue = id("paste");
  let path: string | undefined;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    path = join(dir, `${idValue}.txt`);
    writeFileSync(path, text, "utf8");
  }
  return {
    id: idValue, kind: "text", name: `${name} (${text.split("\n").length} lines)`,
    path, size: Buffer.byteLength(text), text: text.slice(0, 200_000),
  };
}

export async function prepareImage(imagePath: string, outDir: string, maxDim = 1568): Promise<{ path: string; mediaType: string; width?: number; height?: number }> {
  mkdirSync(outDir, { recursive: true });
  let width: number | undefined, height: number | undefined;
  try {
    const { stdout } = await exec("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
      "-of", "csv=s=x:p=0", imagePath,
    ], { timeout: 30_000 });
    const [w, h] = stdout.trim().split("x").map(Number);
    width = w; height = h;
  } catch { /* best-effort */ }

  const rawType = mediaTypeFor(imagePath);
  const needsTranscode = rawType === "application/octet-stream" || (width !== undefined && height !== undefined && (width > maxDim || height > maxDim));
  if (!needsTranscode) {
    return { path: imagePath, mediaType: rawType, width, height };
  }
  const out = join(outDir, `${createHash("sha1").update(imagePath + maxDim).digest("hex").slice(0, 12)}.jpg`);
  try {
    await exec("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", imagePath,
      "-vf", `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      "-q:v", "3", out,
    ], { timeout: 60_000 });
    return { path: out, mediaType: "image/jpeg", width, height };
  } catch (err) {
    if (width && height && width <= maxDim && height <= maxDim) {
      return { path: imagePath, mediaType: rawType, width, height };
    }
    throw err;
  }
}

function mediaTypeFor(path: string): string {
  const ext = extname(path).toLowerCase();
  return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" } as Record<string, string>)[ext] ?? "application/octet-stream";
}

/* ------------------------------------------------------------------ */
/* Video pipeline                                                      */
/* ------------------------------------------------------------------ */

export interface VideoFrame { path: string; time: number }
export interface VideoAnalysis {
  id: string;
  path: string;
  duration: number;
  hasAudio: boolean;
  width?: number;
  height?: number;
  frames: VideoFrame[];
  sceneTimes: number[];
  contactSheet?: string;
  transcript?: string;
  summary: string;
}

export interface VideoOptions {
  tmpRoot: string;
  maxFrames?: number;
  uniformFps?: number;
  sceneThreshold?: number;
  transcribe?: (audioPath: string) => Promise<string | undefined>;
}

const FONTS = [
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/System/Library/Fonts/Helvetica.ttc",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
];

async function sceneChangeTimes(path: string, threshold: number, max: number): Promise<number[]> {
  try {
    const { stdout, stderr } = await exec("ffmpeg", [
      "-hide_banner", "-i", path,
      "-vf", `select='gt(scene,${threshold})',metadata=print:file=-`,
      "-an", "-f", "null", "-",
    ], { maxBuffer: 20 * 1024 * 1024, timeout: 120_000 });
    const text = `${stdout}\n${stderr}`;
    const times: number[] = [];
    for (const m of text.matchAll(/pts_time:([0-9.]+)/g)) {
      const t = Number(m[1]);
      if (Number.isFinite(t)) times.push(t);
      if (times.length >= max) break;
    }
    return [...new Set(times)].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

async function extractAt(video: string, outDir: string, t: number, index: number): Promise<VideoFrame | null> {
  mkdirSync(outDir, { recursive: true });
  const font = FONTS.find((f) => existsSync(f));
  const out = join(outDir, `frame_${String(index).padStart(3, "0")}.jpg`);
  const timecode = fmtTime(t).replace(":", "\\:");
  const draw = font
    ? `drawtext=fontfile=${font.replace(/\\/g, "/")}:text='${timecode}':x=12:y=12:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=5`
    : "";
  const writeFrame = (filter: string) => exec("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ss", String(Math.max(0, t)), "-i", video, "-frames:v", "1",
    "-vf", filter, "-threads", "1", "-q:v", "3", out,
  ], { timeout: 60_000 });
  try {
    if (draw) await writeFrame(draw).catch(() => writeFrame("null"));
    else await writeFrame("null");
    if (!existsSync(out)) return null;
    return { path: out, time: t };
  } catch { return null; }
}

export async function analyzeVideo(videoPath: string, opts: VideoOptions): Promise<VideoAnalysis> {
  const idValue = createHash("sha1").update(videoPath + statSync(videoPath).mtimeMs).digest("hex").slice(0, 12);
  const outDir = join(opts.tmpRoot, "video", idValue);
  mkdirSync(outDir, { recursive: true });
  const probe = await probeVideo(videoPath);
  const maxFrames = opts.maxFrames ?? 24;
  const duration = probe.duration || 0;
  const sceneTimes = await sceneChangeTimes(videoPath, opts.sceneThreshold ?? 0.15, 12);

  // Sample the WHOLE video while preserving a dedicated quota for scene changes across the full duration.
  const span = Math.max(duration || 0.5, 0.5);
  const fps = opts.uniformFps ?? 1;
  const sceneQuota = Math.min(sceneTimes.length, Math.max(1, Math.floor(maxFrames / 3)));
  const selectedScenes = sceneTimes.length <= sceneQuota
    ? sceneTimes
    : Array.from({ length: sceneQuota }, (_, i) => sceneTimes[Math.floor((i * sceneTimes.length) / sceneQuota)]);
  const uniformBudget = Math.max(1, maxFrames - selectedScenes.length);
  const uniform: number[] = [];
  const step = Math.max(1 / fps, span / uniformBudget);
  for (let t = 0; t < span && uniform.length < uniformBudget; t += step) uniform.push(Number(t.toFixed(3)));
  const merged: number[] = [];
  for (const t of [...selectedScenes, ...uniform].sort((a, b) => a - b)) {
    if (merged.length >= maxFrames) break;
    if (!merged.some((m) => Math.abs(m - t) < 0.2)) merged.push(t);
  }

  const frames: VideoFrame[] = [];
  for (const [i, t] of merged.entries()) {
    const frame = await extractAt(videoPath, outDir, t, i);
    if (frame) frames.push(frame);
  }

  let contactSheet: string | undefined;
  if (frames.length) {
    contactSheet = join(outDir, "contact-sheet.jpg");
    try {
      await exec("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-pattern_type", "glob", "-i", join(outDir, "frame_*.jpg"),
        "-vf", "scale=480:-1,tile=4x4:padding=6:margin=6:color=0x111111",
        "-frames:v", "1", contactSheet,
      ], { timeout: 60_000 });
      if (!existsSync(contactSheet)) contactSheet = undefined;
    } catch { contactSheet = undefined; }
  }

  let transcript: string | undefined;
  if (probe.hasAudio && opts.transcribe) {
    const wav = join(outDir, "audio.wav");
    try {
      await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", wav], { timeout: 120_000 });
      if (existsSync(wav)) transcript = await opts.transcribe(wav);
    } catch { /* no transcript */ }
  }

  const frameList = frames.map((f, i) => `${i + 1}. [${fmtTime(f.time)}] ${f.path}`).join("\n");
  const summary = [
    `Video: ${basename(videoPath)}`,
    `Duration: ${duration.toFixed(2)}s · ${probe.width ?? "?"}×${probe.height ?? "?"} · audio: ${probe.hasAudio ? "yes" : "no"}`,
    `Frames extracted: ${frames.length} (uniform ${fps} fps + ${sceneTimes.length} scene changes)`,
    contactSheet ? `Contact sheet: ${contactSheet}` : "",
    ``,
    `## Frames by timecode`,
    frameList,
    transcript ? `\n## Audio transcript\n${transcript.slice(0, 20_000)}` : "\n(no transcript available)",
    `\nUse InspectVideoFrames(video_path="${videoPath}", start_sec, end_sec, fps) to zoom into any moment.`,
  ].filter(Boolean).join("\n");

  return {
    id: idValue, path: videoPath, duration, hasAudio: probe.hasAudio,
    width: probe.width, height: probe.height,
    frames, sceneTimes, contactSheet, transcript,
    summary: summary.slice(0, 100_000),
  };
}

export function videoAttachment(analysis: VideoAnalysis): Attachment {
  return {
    id: analysis.id, kind: "video", name: `${basename(analysis.path)} · ${analysis.frames.length} frames`,
    path: analysis.path,
    meta: {
      duration: analysis.duration, hasAudio: analysis.hasAudio,
      frames: analysis.frames, contactSheet: analysis.contactSheet,
      transcript: analysis.transcript, sceneTimes: analysis.sceneTimes,
      contactSheetAttached: Boolean(analysis.contactSheet),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Local transcription adapters                                        */
/* ------------------------------------------------------------------ */

/** Decode a 16-bit PCM WAV and return its energy metrics when it is small enough to inspect. */
function readWavMetrics(audioPath: string): WavPcmMetrics | null {
  try {
    if (statSync(audioPath).size > MAX_VOICE_AUDIO_BYTES) return null;
    return analyzeWavPcm16(readFileSync(audioPath));
  } catch {
    return null;
  }
}

export async function localTranscriber(audioPath: string): Promise<string | undefined> {
  // Cheap local VAD first: never burn a whisper/OpenAI call on silent audio.
  const metrics = readWavMetrics(audioPath);
  if (isWavSilent(metrics)) return undefined;

  for (const bin of ["whisper-cli", "whisper"]) {
    try {
      const outDir = join(audioPath, "..");
      await exec(bin, ["--model", "base", "--output_format", "txt", "--output_dir", outDir, audioPath], { timeout: 10 * 60_000 });
      const txt = audioPath.replace(/\.[^.]+$/, ".txt");
      if (existsSync(txt)) {
        const text = readFileSync(txt, "utf8").trim();
        if (isLikelyWhisperHallucination(text, metrics?.durationSec)) return undefined;
        if (text) return text;
      }
    } catch { /* try next */ }
  }
  const key = process.env.OPENAI_API_KEY;
  if (!key) return undefined;
  try {
    const audio = readFileSync(audioPath);
    const form = new FormData();
    form.append("file", new Blob([audio], { type: "audio/wav" }), basename(audioPath));
    form.append("model", "whisper-1");
    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: form,
    });
    if (!res.ok) return undefined;
    const data = await res.json() as { text?: string };
    const text = data.text?.trim();
    if (!text || isLikelyWhisperHallucination(text, metrics?.durationSec)) return undefined;
    return text;
  } catch { return undefined; }
}

export function listAttachmentFiles(root: string): string[] {
  try { return readdirSync(root); } catch { return []; }
}

export { copyFileSync, writeFileSync };
