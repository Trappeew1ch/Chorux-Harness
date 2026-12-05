import { createHash } from "node:crypto";
import type { Effort } from "@chorux/core";
import { documentedLevels, REASONING_LEVELS, type ChatGptReasoning } from "./chatgpt-models";
import { contextWindowFor } from "./context";
import catalogSnapshot from "./provider-model-limits.json";

export type ModelWire = "openai" | "deepseek" | "anthropic" | "gemini" | "chatgpt" | "compatible" | "mock";
export type WireOverride = "compatible" | "deepseek";
export type Support = "supported" | "unsupported" | "unknown";

export interface ModelProfile {
  version: 1;
  wire: ModelWire;
  mode: "chat_completions" | "responses" | "messages" | "generate_content" | "mock";
  model: string;
  contextWindow: number;
  maxInput?: number;
  maxOutput?: number;
  toolProfile?: "compact";
  tools: Support;
  images: Support;
  source: "catalog" | "documented" | "configured" | "unknown";
  reasoning: ChatGptReasoning[];
  scope: string;
  verifiedAt?: number;
}

export interface ModelProfileInput {
  protocol: "anthropic" | "openai" | "gemini" | "chatgpt" | "mock";
  model: string;
  baseUrl?: string;
  apiMode?: "chat_completions" | "responses";
  wireOverride?: WireOverride;
  contextWindow?: number;
  localRuntime?: boolean;
  connectionId?: string;
  accountScope?: string;
  reasoning?: ChatGptReasoning[];
}

function endpoint(value?: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch { return ""; }
}

interface CatalogLimits {
  context?: number;
  input?: number;
  output?: number;
  images?: boolean;
}

// models.dev provider catalog snapshot. Use exact model IDs on the matching
// endpoint because the same model can have different limits on another route.
const catalog: Record<string, Record<string, CatalogLimits>> = catalogSnapshot;
const catalogEndpoints = new Map([
  ["https://api.anthropic.com/v1", "anthropic"],
  ["https://api.cerebras.ai/v1", "cerebras"],
  ["https://api.deepseek.com", "deepseek"],
  ["https://api.deepseek.com/v1", "deepseek"],
  ["https://api.fireworks.ai/inference/v1", "fireworks-ai"],
  ["https://api.groq.com/openai/v1", "groq"],
  ["https://api.mistral.ai/v1", "mistral"],
  ["https://api.openai.com/v1", "openai"],
  ["https://api.together.xyz/v1", "togetherai"],
  ["https://api.x.ai/v1", "xai"],
  ["https://generativelanguage.googleapis.com/v1beta", "google"],
  ["https://generativelanguage.googleapis.com/v1beta/openai", "google"],
  ["https://integrate.api.nvidia.com/v1", "nvidia"],
  ["https://opencode.ai/inference/go/openai/v1", "opencode-go"],
  ["https://opencode.ai/inference/openai/v1", "opencode"],
  ["https://opencode.ai/zen/go/v1", "opencode-go"],
  ["https://opencode.ai/zen/v1", "opencode"],
  ["https://openrouter.ai/api/v1", "openrouter"],
]);

export function geminiAccountScope(apiKey?: string): string {
  return createHash("sha256").update(apiKey ?? "").digest("hex");
}

function geminiLevels(model: string): ChatGptReasoning[] {
  const id = model.replace(/^models\//, "");
  if (/^gemini-4-(neon|hydrogen)(?:-(preview|\d{3}))?$/.test(id)) return ["low", "medium", "high", "xhigh"];
  if (/^gemini-(4-(carbon|argon)|3\.8-flash|3(?:\.1)?-pro)(?:-(preview|\d{3}))?$/.test(id)) return ["low", "medium", "high"];
  if (/^gemini-3(\.6|\.5)?-flash(?:-lite)?(?:-(preview|\d{3}))?$/.test(id)) return ["minimal", "low", "medium", "high"];
  return [];
}

export function modelProfile(input: ModelProfileInput): ModelProfile {
  const { protocol, model } = input;
  const base = endpoint(input.baseUrl);
  const host = base ? new URL(base).hostname : "";
  const wire = protocol !== "openai" ? protocol
    : input.wireOverride ?? (host === "api.deepseek.com" ? "deepseek"
      : host === "api.openai.com" || !input.baseUrl ? "openai" : "compatible");
  const nativeResponses = wire === "openai" && /^gpt-6\.2-(?:astra|sol)(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
  const mode = wire === "gemini" ? "generate_content" : wire === "anthropic" ? "messages" : wire === "mock" ? "mock" : wire === "chatgpt" || nativeResponses ? "responses"
    : input.apiMode ?? "chat_completions";
  // Third-party gateways can accept very different options for the same model ID.
  const reasoning = wire === "deepseek" ? ["none", "low", "high", "max"] as ChatGptReasoning[]
    : wire === "openai" ? documentedLevels(model)
    : wire === "chatgpt" ? input.reasoning ?? [] : wire === "gemini" ? geminiLevels(model) : [];
  const scope = createHash("sha256").update(JSON.stringify([1, input.connectionId, base, wire, mode, model, ...(wire === "gemini" ? [input.accountScope] : [])])).digest("hex");
  const modelId = model.replace(/^models\//, "");
  const isUnsupportedGeminiSpecialty = /embedding|aqa|imagen|veo|-tts\b|-image\b|-live\b|robotics|computer-use/i.test(modelId);
  const knownGemini = wire === "gemini" && !isUnsupportedGeminiSpecialty && (
    reasoning.length > 0
    || /^gemini-(?:2(?:\.0|\.5)?|3(?:\.\d+)?|4)-/.test(modelId)
    || /^gemini-(?:flash|pro)-latest$/.test(modelId)
  );
  const compact = wire === "compatible" && input.localRuntime;
  const catalogProvider = catalogEndpoints.get(base) ?? (!input.baseUrl && (wire === "openai" || wire === "anthropic") ? wire : undefined);
  const models = !compact && catalogProvider ? catalog[catalogProvider] : undefined;
  const limits = models && Object.hasOwn(models, modelId) ? models[modelId] : undefined;
  const source = input.contextWindow || input.wireOverride ? "configured" : limits || wire === "chatgpt" ? "catalog"
    : wire === "gemini" && !knownGemini ? "unknown"
    : wire === "compatible" ? "unknown" : "documented";
  const detectedWindow = limits?.context ?? contextWindowFor(modelId, wire === "compatible" ? 32_000 : knownGemini ? 1_048_576 : 128_000);
  const contextWindow = input.contextWindow ?? (compact ? Math.min(detectedWindow, 16_384) : detectedWindow);
  const images = wire === "mock" ? "supported"
    : limits?.images !== undefined ? (limits.images ? "supported" : "unsupported")
    : knownGemini || wire === "anthropic" || wire === "chatgpt" ? "supported"
    : wire === "openai" && /^(?:gpt-(?:4o|4\.1|5|6)|o1(?!-mini)|o3|o4-mini)/.test(model) ? "supported" : "unknown";
  return {
    version: 1, model, wire, mode, contextWindow, reasoning, source, scope, images,
    tools: wire === "compatible" || (wire === "gemini" && !knownGemini) ? "unknown" : "supported",
    ...(limits?.input ? { maxInput: limits.input } : {}),
    ...(compact ? { toolProfile: "compact", maxOutput: 4096 }
      : limits?.output ? { maxOutput: limits.output }
      : knownGemini ? { maxOutput: 65_536 } : {}),
  };
}

export function reasoningLevel(profile: ModelProfile, effort: Exclude<Effort, "auto">, requested?: ChatGptReasoning): ChatGptReasoning | undefined {
  if (requested) return profile.reasoning.includes(requested) ? requested : undefined;
  const target: ChatGptReasoning = effort === "standard"
    ? (profile.wire === "deepseek" ? "none" : "low")
    : effort === "high" ? "high"
    : profile.wire === "deepseek" ? "max" : "xhigh";
  const index = REASONING_LEVELS.indexOf(target);
  return profile.reasoning.filter((value) => REASONING_LEVELS.indexOf(value) <= index).at(-1) ?? profile.reasoning[0];
}
