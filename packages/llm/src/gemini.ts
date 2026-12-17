import { createHash, randomUUID } from "node:crypto";
import { normalizeObjectToolSchema, type ProviderPartState } from "@chorux/core";
import { fetchWithRetry, sseEvents } from "./index";
import type { LlmProvider, LlmRequest, LlmStreamEvent, NativeModelPart } from "./index";
import { reasoningLevel, type ModelProfile } from "./model-profile";
import { extractProviderErrorMessage, httpFailure, ProviderFailure, readHttpFailure } from "./provider-error";

export const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

interface GeminiConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  maxTokens?: number;
  profile: ModelProfile;
}

type GeminiCall = { id?: string; name: string; args: Record<string, unknown> };
type GeminiPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: GeminiCall;
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
    parts?: Array<{ inlineData: { mimeType: string; data: string } }>;
  };
};

type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

interface GeminiChunk {
  candidates?: Array<{ index?: number; finishReason?: string; content?: { parts?: GeminiPart[] } }>;
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string; status?: string };
  usageMetadata?: {
    promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number;
  };
}

function functionName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/.test(name) && !name.startsWith("chorux_fn_")
    ? name
    : "chorux_fn_" + createHash("sha256").update(name).digest("hex").slice(0, 40);
}

function geminiContents(req: LlmRequest, scope: string, multimodalResults: boolean, supportsImages = true): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const pairedCalls = new Map<string, GeminiCall>();
  const push = (role: GeminiContent["role"], part: GeminiPart) => {
    if (contents.at(-1)?.role !== role) contents.push({ role, parts: [] });
    contents.at(-1)!.parts.push(part);
  };
  for (const [index, message] of req.messages.entries()) {
    const role = message.role === "assistant" ? "model" : "user";
    const next = req.messages[index + 1];
    const results = new Set(next?.role === "user"
      ? next.content.flatMap((part) => part.type === "tool_result" ? [part.id] : []) : []);
    const calls = message.content.filter((part) => part.type === "tool_call");
    // A fallback or a compacted turn can lack provider state or its result.
    // Replay a complete native batch only when its original pair is present.
    const nativeBatch = calls.every((call) => call.providerState?.scope === scope && results.has(call.id));
    for (const part of message.content) {
      const state = "providerState" in part && part.providerState?.scope === scope ? part.providerState : undefined;
      const signature = state?.signature ? { thoughtSignature: state.signature } : {};
      switch (part.type) {
        case "text":
          push(role, { text: part.text, ...signature });
          break;
        case "thinking":
          if (state && (part.text || state.signature)) push("model", { text: part.text, thought: true, ...signature });
          break;
        case "image":
          if (supportsImages) push(role, { inlineData: { mimeType: part.mediaType, data: part.data } });
          else push(role, { text: "[Image omitted: current model does not support image input.]" });
          break;
        case "tool_call": {
          if (!nativeBatch || !state) {
            push("model", { text: `[Previous tool call ${part.name}] ${JSON.stringify(part.input)}` });
            break;
          }
          const call: GeminiCall = {
            ...(state.callId ? { id: state.callId } : {}), name: functionName(part.name),
            args: part.input as Record<string, unknown>,
          };
          pairedCalls.set(part.id, call);
          push("model", { functionCall: call, ...signature });
          break;
        }
        case "tool_result": {
          const call = pairedCalls.get(part.id);
          const images = supportsImages
            ? (part.images?.map(({ mediaType, data }) => ({ inlineData: { mimeType: mediaType, data } })) ?? [])
            : [];
          const omittedNote = !supportsImages && part.images?.length
            ? "\n[Image output omitted: current model does not support image input.]"
            : "";
          const content = part.content + omittedNote;
          if (call) {
            pairedCalls.delete(part.id);
            push("user", { functionResponse: {
              ...(call.id ? { id: call.id } : {}), name: call.name,
              response: { [part.isError ? "error" : "output"]: content },
              ...(multimodalResults && images.length ? { parts: images } : {}),
            } });
          } else {
            push("user", { text: `[Previous tool result ${part.name}]\n${content}` });
            for (const image of images) push("user", image);
          }
          break;
        }
      }
    }
  }
  if (contents[0]?.role === "model") contents.unshift({ role: "user", parts: [{ text: "(session resumed)" }] });
  return contents;
}

function geminiThinking(req: LlmRequest, profile: ModelProfile, maxOutputTokens: number) {
  const level = reasoningLevel(profile, req.effort, req.chatGptReasoning);
  if (level) {
    req.onReasoning?.(level);
    return { thinkingLevel: level.toUpperCase(), includeThoughts: true };
  }
  if (profile.reasoning.length === 0 && /^gemini-2\.5-(pro|flash)/.test(profile.model.replace(/^models\//, ""))) {
    const pro = /^gemini-2\.5-pro/.test(profile.model.replace(/^models\//, ""));
    const requested = Math.min(req.thinkingBudget, maxOutputTokens - 1, pro ? 32_768 : 24_576);
    // Pro can only think with a fixed budget of at least 128 or dynamic mode.
    const budget = pro ? (requested >= 128 ? requested : -1) : Math.max(0, requested);
    req.onReasoning?.(budget === -1 ? "dynamic thinking" : budget ? `${budget.toLocaleString("en-US")} thinking tokens` : "off");
    return { thinkingBudget: budget, ...(budget !== 0 ? { includeThoughts: true } : {}) };
  }
  req.onReasoning?.("provider default");
  return undefined;
}

function toNativePart(
  wire: GeminiPart, scope: string, names: ReadonlyMap<string, string>, callId: () => string,
): NativeModelPart | undefined {
  const state: ProviderPartState = {
    scope, ...(typeof wire.thoughtSignature === "string" && wire.thoughtSignature ? { signature: wire.thoughtSignature } : {}),
  };
  if (wire.functionCall) {
    const call = wire.functionCall;
    const name = names.get(call.name);
    if (!name || (call.args !== undefined && (!call.args || typeof call.args !== "object" || Array.isArray(call.args)))
        || "partialArgs" in call || "willContinue" in call) {
      throw new ProviderFailure("invalid_response", "Gemini returned an invalid or incomplete tool call.");
    }
    if (typeof call.id === "string" && call.id) state.callId = call.id;
    // Gemini IDs are optional and may repeat across turns. Our journal keys must never do so.
    return { type: "tool_call", id: callId(), name, input: call.args ?? {}, providerState: state };
  }
  if (typeof wire.text === "string" || state.signature) {
    if (!wire.text && !state.signature) return undefined;
    return { type: wire.thought ? "thinking" : "text", text: wire.text ?? "", providerState: state };
  }
  return undefined;
}

function appendPart(parts: NativeModelPart[], part: NativeModelPart): void {
  const previous = parts.at(-1);
  if (part.type !== "tool_call" && previous?.type === part.type
      && !previous.providerState?.signature && !part.providerState?.signature) {
    previous.text += part.text;
  } else {
    parts.push(part);
  }
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export class GeminiProvider implements LlmProvider {
  readonly id = "gemini";
  readonly profile: ModelProfile;
  constructor(private readonly config: GeminiConfig) { this.profile = config.profile; }
  get model(): string { return this.config.model; }
  get supportsVision(): boolean { return this.profile.images === "supported"; }

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const model = this.model.replace(/^models\//, "");
    if (!/^[A-Za-z0-9_.-]+$/.test(model)) throw new ProviderFailure("invalid_request", "Invalid Gemini model ID.");
    const maximum = Math.min(req.maxTokens ?? this.config.maxTokens ?? 8192, this.profile.maxOutput ?? Infinity);
    const thinkingConfig = geminiThinking(req, this.profile, maximum);
    const names = new Map(req.tools.map((tool) => [functionName(tool.name), tool.name]));
    const generationConfig = { maxOutputTokens: maximum, ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) };
    const system = [req.systemStatic, req.systemDynamic].filter(Boolean).join("\n\n");
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/models/${model}:streamGenerateContent?alt=sse`;
    const res = await fetchWithRetry(url, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": this.config.apiKey },
      redirect: "error",
      body: JSON.stringify({
        contents: geminiContents(req, this.profile.scope, /^gemini-[34](?:\.|-)/.test(model), this.profile.images !== "unsupported"),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(req.tools.length ? { tools: [{ functionDeclarations: req.tools.map((tool) => ({
          name: functionName(tool.name), description: tool.description, parametersJsonSchema: normalizeObjectToolSchema(tool.inputSchema),
        })) }] } : {}),
        generationConfig,
      }),
      signal: req.signal,
    }, { skipRetryOnRateLimit: req.skipRetryOnRateLimit, onRetry: req.onRetry, onRateLimit: req.onRateLimit });
    if (!res.ok) throw await readHttpFailure("Gemini", res);

    let finish: string | undefined;
    let started = false;
    let use: GeminiChunk["usageMetadata"];
    const parts: NativeModelPart[] = [];
    const batch = randomUUID();
    let calls = 0;
    const wireIds = new Set<string>();
    for await (const event of sseEvents(res, { idleTimeoutMs: req.idleTimeoutMs, signal: req.signal })) {
      let chunk: GeminiChunk;
      try { chunk = JSON.parse(event.data); }
      catch { throw new ProviderFailure("invalid_response", "Gemini returned invalid streaming data."); }
      if (!chunk || typeof chunk !== "object") throw new ProviderFailure("invalid_response", "Gemini returned invalid streaming data.");
      if (chunk.error) {
        const status = tokens(chunk.error.code) || 500;
        const detail = extractProviderErrorMessage(chunk.error);
        throw httpFailure("Gemini", status, detail ? `Gemini returned HTTP ${status}: ${detail}` : undefined);
      }
      if (chunk.promptFeedback?.blockReason) finish = chunk.promptFeedback.blockReason;
      use = chunk.usageMetadata ?? use;
      const candidate = chunk.candidates?.find((entry) => (entry.index ?? 0) === 0);
      if (!candidate) continue;
      for (const wire of candidate.content?.parts ?? []) {
        const part = toNativePart(wire, this.profile.scope, names, () => `gemini_${batch}_${++calls}`);
        if (!part) continue;
        if (part.providerState?.callId) {
          if (wireIds.has(part.providerState.callId)) throw new ProviderFailure("invalid_response", "Gemini returned duplicate tool call IDs.");
          wireIds.add(part.providerState.callId);
        }
        appendPart(parts, part);
        if (!started) { started = true; yield { type: "progress" }; }
        if (part.type === "text" && part.text) yield { type: "text_delta", text: part.text };
        if (part.type === "thinking" && part.text) yield { type: "thinking_delta", text: part.text };
      }
      finish = candidate.finishReason ?? finish;
    }
    if (use?.promptTokenCount !== undefined) {
      const input = tokens(use.promptTokenCount);
      const cached = Math.min(input, tokens(use.cachedContentTokenCount));
      yield { type: "usage", inputTokens: input - cached, cachedTokens: cached, contextTokens: input,
        outputTokens: tokens(use.candidatesTokenCount) + tokens(use.thoughtsTokenCount) };
    }
    if (!finish || finish === "MAX_TOKENS") throw new ProviderFailure("partial_response", "Gemini stopped before completing its response.");
    if (finish !== "STOP") {
      const invalidCall = finish === "MALFORMED_FUNCTION_CALL" || finish === "UNEXPECTED_TOOL_CALL";
      throw new ProviderFailure(invalidCall ? "invalid_response" : "rejected",
        invalidCall ? "Gemini could not complete a tool call." : "Gemini declined to complete this response.");
    }
    if (calls && /^gemini-[34](?:\.|-)/.test(model)
        && !parts.find((part) => part.type === "tool_call")?.providerState?.signature) {
      throw new ProviderFailure("invalid_response", "Gemini returned a tool call without its required reasoning signature.");
    }
    for (const part of parts) {
      if (part.type === "tool_call") yield { type: "tool_call", id: part.id, name: part.name, input: part.input };
    }
    yield { type: "native_parts", parts };
    yield { type: "done", stopReason: calls ? "tool_calls" : "stop" };
  }
}
