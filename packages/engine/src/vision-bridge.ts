import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ChatMessage } from "@chorux/core";
import { ProviderFailure, type LlmProvider } from "@chorux/llm";
import type { Storage } from "@chorux/storage";

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const VISION_CACHE_PREFIX = "vision-analysis:";

export interface EncodedRasterImage {
  mediaType: string;
  data: string;
  sha256: string;
}

export interface VisionAnalysisEntry {
  model: string;
  analysis: string;
}

export interface VisionProviderCandidate {
  provider: LlmProvider;
  connection: string;
}

interface VisionTarget {
  path: string;
  label: string;
  sourceDescription: string;
  toolContext?: string;
  userFocus?: string;
  encoded: EncodedRasterImage;
}

interface CachedVisionEntry {
  model: string;
  analysis: string;
  analyzedAt: number;
}

export function readImageBase64(path: string): EncodedRasterImage | null {
  try {
    const mediaType = IMAGE_TYPES[extname(path).toLowerCase()];
    if (!mediaType || !existsSync(path)) return null;
    const buf = readFileSync(path);
    if (buf.length > MAX_IMAGE_BYTES) return null;
    return {
      mediaType,
      data: buf.toString("base64"),
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  } catch {
    return null;
  }
}

export function recentToolImageKeys(history: ChatMessage[], limit = 4): Set<string> {
  const keys = new Set<string>();
  for (let index = history.length - 1; index >= 0 && keys.size < limit; index--) {
    for (const part of [...history[index].parts].reverse()) {
      if (part.type !== "tool_result") continue;
      for (const attachment of [...(part.attachments ?? [])].reverse()) {
        if (attachment.kind === "image" && keys.size < limit) keys.add(`${part.id}:${attachment.path}`);
      }
    }
  }
  return keys;
}

function collectVisionTargets(history: ChatMessage[], toolImageKeys: Set<string>, maxAttachmentImages = 6): VisionTarget[] {
  let latestUserText = "";
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user" || history[i].meta?.kind === "compact-control") continue;
    const text = history[i].parts
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text.trim())
      .filter(Boolean)
      .join("\n");
    if (text) {
      latestUserText = text.slice(0, 1500);
      break;
    }
  }

  const targetsByPath = new Map<string, VisionTarget>();
  const toolInputById = new Map<string, string>();
  for (const m of history) {
    for (const p of m.parts) {
      if (p.type === "tool_call") {
        toolInputById.set(p.id, `${p.name}(${JSON.stringify(p.input ?? {}).slice(0, 300)})`);
      }
    }
  }

  let attachmentCount = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const m = history[index];
    if (m.role === "system" || m.meta?.kind === "compact-control") continue;
    for (const p of [...m.parts].reverse()) {
      if (p.type === "tool_result") {
        for (const a of [...(p.attachments ?? [])].reverse()) {
          if (a.kind !== "image" || !a.path || !toolImageKeys.has(`${p.id}:${a.path}`)) continue;
          if (targetsByPath.has(a.path)) continue;
          const encoded = readImageBase64(a.path);
          if (!encoded) continue;
          const callHint = toolInputById.get(p.id);
          targetsByPath.set(a.path, {
            path: a.path,
            label: a.label ?? basename(a.path),
            sourceDescription: `Tool output from ${callHint ?? p.name}`,
            toolContext: p.content?.slice(0, 1200),
            userFocus: latestUserText || undefined,
            encoded,
          });
        }
      } else if (p.type === "attachment" && attachmentCount < maxAttachmentImages) {
        const a = p.attachment;
        const path = a.kind === "image" ? a.path
          : a.kind === "video" && typeof a.meta?.contactSheet === "string" ? a.meta.contactSheet as string : undefined;
        if (!path || targetsByPath.has(path)) continue;
        const encoded = readImageBase64(path);
        if (!encoded) continue;
        attachmentCount++;
        targetsByPath.set(path, {
          path,
          label: a.name || basename(path),
          sourceDescription: a.kind === "video" ? "Video contact sheet attachment" : "User image attachment",
          toolContext: a.text?.slice(0, 1200),
          userFocus: latestUserText || undefined,
          encoded,
        });
      }
    }
  }

  return [...targetsByPath.values()].reverse();
}

function buildVisionSystemPrompt(primaryModel: string): string {
  return [
    `You are a dedicated visual-analysis bridge helping ${primaryModel}, a text-only model that cannot perceive images directly.`,
    `Inspect the supplied image thoroughly and return a complete, self-contained visual analysis directly to ${primaryModel} so it can continue its work as if it had seen the pixels itself.`,
    "Strict guidelines:",
    "- Do NOT attempt to invoke tools or act as if you are taking over the conversation.",
    "- Transcribe all visible text, headings, UI labels, form values, URLs, error banners, logs, code, and status text verbatim.",
    "- Describe the full layout and visual hierarchy: regions, components, spacing, alignment, theme/colors, charts/diagrams, and imagery.",
    "- Highlight UI state and any visual defects: overlapping or clipped elements, broken assets, contrast/readability issues, empty/loading/disabled states, and highlighted targets.",
    "- Emphasize details most relevant to the active task while still reporting the whole image so nothing important is omitted.",
    "- Only describe what is directly visible; state clearly if something is unreadable or cut off.",
  ].join("\n");
}

function buildVisionUserPrompt(primaryModel: string, target: VisionTarget): string {
  return [
    `Target model needing visual context: ${primaryModel}`,
    `Image: ${target.label}`,
    `Source: ${target.sourceDescription}`,
    target.toolContext ? `Associated text/metadata:\n${target.toolContext}` : "",
    target.userFocus ? `Current user request:\n${target.userFocus}` : "",
    "Provide the complete visual analysis below (Overview, Visible Text Verbatim, Layout & Visual Structure, States & Visual Defects, Task-Relevant Details).",
  ].filter(Boolean).join("\n\n");
}

async function runSingleVisionAnalysis(
  candidate: VisionProviderCandidate,
  primaryModel: string,
  target: VisionTarget,
  parentSignal: AbortSignal,
  onActivity?: () => void,
): Promise<string> {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(90_000)]);
  let text = "";
  let stopReason: string | undefined;
  const maxTokens = Math.min(4096, candidate.provider.profile?.maxOutput ?? 4096);

  for await (const ev of candidate.provider.stream({
    systemStatic: buildVisionSystemPrompt(primaryModel),
    systemDynamic: "",
    messages: [{
      role: "user",
      content: [
        { type: "image", mediaType: target.encoded.mediaType, data: target.encoded.data },
        { type: "text", text: buildVisionUserPrompt(primaryModel, target) },
      ],
    }],
    tools: [],
    effort: "standard",
    thinkingBudget: 0,
    maxTokens,
    signal,
  })) {
    if (parentSignal.aborted) break;
    if (ev.type === "progress" || ev.type === "thinking_delta") onActivity?.();
    else if (ev.type === "text_delta") {
      text += ev.text;
      onActivity?.();
    } else if (ev.type === "done") {
      stopReason = ev.stopReason;
    }
  }

  parentSignal.throwIfAborted();
  const cleaned = text.trim();
  if (!cleaned) {
    throw new ProviderFailure("invalid_response", `${candidate.provider.model} returned an empty visual analysis.`);
  }
  if (stopReason === "length" || stopReason === "max_tokens") {
    return `${cleaned}\n[Visual analysis reached output token limit.]`;
  }
  return cleaned;
}

/**
 * Resolves cached or fresh visual analyses for all active images when the primary model cannot
 * process image pixels directly, using an available vision-capable helper model.
 */
export async function analyzeHistoryImages(opts: {
  history: ChatMessage[];
  primaryModel: string;
  storage: Storage;
  candidates: VisionProviderCandidate[];
  signal: AbortSignal;
  onActivity?: () => void;
  onUnsupportedCandidate?: (provider: LlmProvider) => void;
  onAnalyzed?: (winner: VisionProviderCandidate, freshCount: number) => void;
}): Promise<Map<string, VisionAnalysisEntry>> {
  const { history, primaryModel, storage, candidates, signal, onActivity, onUnsupportedCandidate, onAnalyzed } = opts;
  const toolImageKeys = recentToolImageKeys(history);
  const targets = collectVisionTargets(history, toolImageKeys);
  const resolved = new Map<string, VisionAnalysisEntry>();
  if (!targets.length) return resolved;

  const byHash = new Map<string, VisionTarget[]>();
  const pending: VisionTarget[] = [];

  for (const target of targets) {
    const cached = storage.getKV<CachedVisionEntry | null>(`${VISION_CACHE_PREFIX}${target.encoded.sha256}`, null);
    if (cached?.analysis) {
      resolved.set(target.path, { model: cached.model, analysis: cached.analysis });
      continue;
    }
    const group = byHash.get(target.encoded.sha256);
    if (group) {
      group.push(target);
    } else {
      byHash.set(target.encoded.sha256, [target]);
      pending.push(target);
    }
  }

  if (!pending.length || !candidates.length) return resolved;

  const usable = candidates.filter((c) => c.provider.profile?.images !== "unsupported");
  if (!usable.length) return resolved;

  let winner: VisionProviderCandidate | undefined;
  let freshCount = 0;

  const analyzeWithFailover = async (target: VisionTarget): Promise<void> => {
    const ordered = winner ? [winner, ...usable.filter((c) => c !== winner)] : usable;
    for (const candidate of ordered) {
      if (signal.aborted) return;
      try {
        onActivity?.();
        const analysis = await runSingleVisionAnalysis(candidate, primaryModel, target, signal, onActivity);
        winner ??= candidate;
        freshCount++;
        const entry: CachedVisionEntry = { model: candidate.provider.model, analysis, analyzedAt: Date.now() };
        storage.setKV(`${VISION_CACHE_PREFIX}${target.encoded.sha256}`, entry);
        for (const alias of byHash.get(target.encoded.sha256) ?? [target]) {
          resolved.set(alias.path, { model: candidate.provider.model, analysis });
        }
        return;
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof ProviderFailure && err.status === 400 && candidate.provider.profile?.images !== "supported") {
          onUnsupportedCandidate?.(candidate.provider);
        }
        // Try next vision candidate cleanly if this one failed.
      }
    }
  };

  // Validate first candidate sequentially to avoid fanning failures across all images at once.
  await analyzeWithFailover(pending[0]);
  if (pending.length > 1 && !signal.aborted) {
    const concurrency = 3;
    for (let i = 1; i < pending.length; i += concurrency) {
      if (signal.aborted) break;
      await Promise.all(pending.slice(i, i + concurrency).map(analyzeWithFailover));
    }
  }

  if (winner && freshCount > 0) onAnalyzed?.(winner, freshCount);
  return resolved;
}
