import {
  lastSystemWakeAt,
  normalizeObjectToolSchema,
  onSystemWake,
  parseDsmlToolCalls,
  redact,
  StreamMarkupFilter,
  type Effort,
  type TextPart,
  type ThinkingPart,
  type ToolCallPart,
} from "@chorux/core";
import { GeminiProvider, GEMINI_API_BASE } from "./gemini";
import { geminiAccountScope } from "./model-profile";
import type { ChatGptModel, ChatGptReasoning } from "./chatgpt-models";
import { createHash, randomUUID } from "node:crypto";
import { modelProfile, reasoningLevel, type ModelProfile, type WireOverride } from "./model-profile";
import { httpFailure, isContextLengthFailure, isContextLengthMessage, MalformedToolArguments, normalizeProviderFailure, ProviderFailure, readHttpFailure, streamingFailure } from "./provider-error";

/* ------------------------------------------------------------------ */
/* Shared wire types                                                   */
/* ------------------------------------------------------------------ */

export interface LlmToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmImage { mediaType: string; data: string }

export type NativeModelPart = TextPart | ToolCallPart | ThinkingPart;

export type LlmBlock =
  | NativeModelPart
  | { type: "image"; mediaType: string; data: string }
  | { type: "tool_result"; id: string; name: string; content: string; isError?: boolean; images?: LlmImage[] };

export interface LlmMessage {
  role: "user" | "assistant";
  content: LlmBlock[];
}

export interface LlmRequest {
  systemStatic: string;
  systemDynamic: string;
  messages: LlmMessage[];
  tools: LlmToolDef[];
  effort: Exclude<Effort, "auto">;
  chatGptReasoning?: ChatGptReasoning;
  thinkingBudget: number;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  sessionId?: string;
  promptCacheKey?: string;
  /** surfaced so the harness can show a quiet "waiting for provider" line */
  onReasoning?: (effective: string) => void;
  /** The agent loop owns the rate-limit wait budget for this request. */
  skipRetryOnRateLimit?: boolean;
  onRetry?: (info: ProviderRetryInfo) => void;
  /** Normalized rate-limit/quota headers from every HTTP response attempt. */
  onRateLimit?: (info: ProviderRateLimitInfo) => void;
  onProviderAttempt?: (provider: LlmProvider, label: string, connectionId?: string) => void;
  onDegraded?: (info: { from: string; to: string; message: string }) => void;
}

export interface ProviderRetryInfo {
  attempt: number;
  attempts: number;
  waitMs: number;
  status?: number;
  reason?: string;
}

export interface ProviderRateLimitWindow {
  limit?: number;
  remaining?: number;
  /** Reset value exactly as sent by the provider (duration or HTTP date). */
  reset?: string;
  /** Reset interpreted relative to when the response was received. */
  resetAt?: string;
  resetAfterMs?: number;
}

export interface ProviderRateLimitInfo {
  requests?: ProviderRateLimitWindow;
  tokens?: ProviderRateLimitWindow;
  inputTokens?: ProviderRateLimitWindow;
  outputTokens?: ProviderRateLimitWindow;
  retryAfterMs?: number;
  /** Recognized rate-limit/quota headers, lower-cased and unmodified. */
  headers: Record<string, string>;
}

export type LlmStreamEvent =
  /** One-shot signal that text, thinking, or tool activity has started. */
  | { type: "progress" }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "thinking_signature"; signature: string }
  | { type: "native_parts"; parts: NativeModelPart[] }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "usage"; inputTokens: number; outputTokens: number; cachedTokens?: number; contextTokens?: number }
  | { type: "done"; stopReason: string };

export interface LlmProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  readonly profile?: ModelProfile;
  stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent>;
}

/* ------------------------------------------------------------------ */
/* SSE helper                                                          */
/* ------------------------------------------------------------------ */

class StreamProgress {
  private emitted = false;
  take(): LlmStreamEvent[] {
    if (this.emitted) return [];
    this.emitted = true;
    return [{ type: "progress" }];
  }
}

function* parseSseBlock(raw: string): Generator<{ event?: string; data: string }> {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim() || undefined;
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length) yield { event, data: data.join("\n") };
}

export interface SseOptions {
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

function defaultStreamIdleMs(): number {
  const envIdle = Number(process.env.CHORUX_STREAM_IDLE_MS);
  return Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : 240_000;
}

function wakeGraceMs(): number {
  const env = Number(process.env.CHORUX_WAKE_GRACE_MS);
  return Number.isFinite(env) && env >= 50 ? env : 4_000;
}

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : abortError();
  return new Promise((resolve, reject) => {
    let settled = false;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubWake = onSystemWake(() => {
      if (settled || wakeTimer) return;
      // Half-open TCP sockets after MacBook sleep freeze indefinitely until timed out;
      // give the socket a brief grace period to deliver bytes after wake, then fail over cleanly.
      wakeTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ProviderFailure("timeout", "The model stream stalled across system sleep; reconnecting."));
      }, wakeGraceMs());
    });
    const timer = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new ProviderFailure("timeout", `The model stream stalled for ${Math.round(idleTimeoutMs / 1000)}s without receiving data.`));
        }, idleTimeoutMs)
      : undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (wakeTimer) clearTimeout(wakeTimer);
      unsubWake();
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (chunk) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(chunk);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export async function* sseEvents(res: Response, opts: SseOptions = {}): AsyncGenerator<{ event?: string; data: string }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const idleTimeoutMs = opts.idleTimeoutMs ?? defaultStreamIdleMs();
  let buf = "";
  let exhausted = false;
  try {
    while (true) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await readStreamChunk(reader, idleTimeoutMs, opts.signal);
      } catch (err) {
        if (err instanceof ProviderFailure) throw err;
        if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) throw err;
        throw new ProviderFailure("partial_response", err instanceof Error ? err.message : "The model stream dropped.");
      }
      const { done, value } = chunk;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buf)) !== null) {
        const raw = buf.slice(0, match.index);
        buf = buf.slice(match.index + match[0].length);
        yield* parseSseBlock(raw);
      }
    }
    buf += dec.decode();
    exhausted = true;
    if (buf) yield* parseSseBlock(buf);
  } finally {
    if (!exhausted) await Promise.race([reader.cancel().catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
    try { reader.releaseLock(); } catch { /* noop */ }
  }
}

/* ------------------------------------------------------------------ */
/* HTTP retry helper                                                   */
/* ------------------------------------------------------------------ */

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const RETRYABLE_ERROR =
  /(ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_|socket hang up|fetch failed|network|premature close|connection reset|broken pipe|temporarily unavailable|unexpected eof)/i;

export function isTransientProviderFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  const failure = normalizeProviderFailure(error, signal);
  return failure.code === "rate_limit"
    || failure.code === "unavailable"
    || failure.code === "timeout"
    || failure.code === "partial_response";
}

export async function retryTransient<T>(
  fn: (attempt: number) => Promise<T>,
  opts: {
    attempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
    isRetryable?: (err: unknown) => boolean;
    onRetry?: (info: ProviderRetryInfo) => void;
  } = {},
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const envBase = Number(process.env.CHORUX_RETRY_BASE_MS);
  const baseDelayMs = opts.baseDelayMs ?? (Number.isFinite(envBase) && envBase >= 0 ? Math.min(envBase, 5_000) : 1_500);
  const maxDelayMs = opts.maxDelayMs ?? 120_000;
  const retryable = opts.isRetryable ?? ((err: unknown) => isTransientProviderFailure(err, opts.signal));
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : abortError();
    try {
      return await fn(attempt);
    } catch (err) {
      if (isAbortError(err, opts.signal)) throw err;
      if (attempt === attempts - 1 || !retryable(err)) throw err;
      const waitMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      opts.onRetry?.({
        attempt: attempt + 1,
        attempts,
        waitMs,
        reason: err instanceof Error ? err.message : String(err),
      });
      await sleep(waitMs, [opts.signal]);
    }
  }
  throw new Error("retryTransient: attempts exhausted");
}

export interface FetchRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  onRetry?: (info: ProviderRetryInfo) => void;
  onRateLimit?: (info: ProviderRateLimitInfo) => void;
  skipRetryOnRateLimit?: boolean;
}

function abortError(): Error {
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; message?: string };
  return e.name === "AbortError" || /abort/i.test(e.message ?? "");
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? ` ${err.cause.message}` : "";
    return RETRYABLE_ERROR.test(`${err.message}${cause}`);
  }
  return RETRYABLE_ERROR.test(String(err));
}

function resetWindow(value: string, receivedAt: number): Pick<ProviderRateLimitWindow, "resetAt" | "resetAfterMs"> {
  const raw = value.trim();
  let ms: number | undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else if (/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(raw)) {
    const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    ms = 0;
    for (const part of raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) ms += Number(part[1]) * units[part[2]];
  } else {
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) ms = at - receivedAt;
  }
  if (ms === undefined || !Number.isFinite(ms)) return {};
  const resetAfterMs = Math.max(0, ms);
  return { resetAfterMs, resetAt: new Date(receivedAt + resetAfterMs).toISOString() };
}

/** Parse OpenAI-style and Anthropic-style quota headers without requiring any of them. */
export function rateLimitInfoFromHeaders(headers: Headers, receivedAt = Date.now()): ProviderRateLimitInfo | undefined {
  const rawHeaders: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (/(?:ratelimit|rate-limit|quota|^retry-after$)/i.test(name)) rawHeaders[name.toLowerCase()] = value.trim();
  }
  if (!Object.keys(rawHeaders).length) return undefined;

  const info: ProviderRateLimitInfo = { headers: rawHeaders };
  const windows: Record<string, ProviderRateLimitWindow> = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const normalized = name.replace(/^x-/, "").replace(/^anthropic-/, "").replace(/^rate-limit/, "ratelimit");
    const match = /^(?:ratelimit|quota)-(?:(limit|remaining|reset)-)?(requests|tokens|input-tokens|output-tokens)(?:-(limit|remaining|reset))?$/.exec(normalized);
    if (!match) continue;
    const field = match[1] ?? match[3];
    const metric = match[2];
    const target = metric === "requests" ? "requests"
      : metric === "tokens" ? "tokens"
      : metric === "input-tokens" ? "inputTokens" : "outputTokens";
    const window = windows[target] ??= {};
    if (field === "reset") {
      window.reset = value;
      Object.assign(window, resetWindow(value, receivedAt));
    } else {
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0) window[field as "limit" | "remaining"] = number;
    }
  }
  if (windows.requests) info.requests = windows.requests;
  if (windows.tokens) info.tokens = windows.tokens;
  if (windows.inputTokens) info.inputTokens = windows.inputTokens;
  if (windows.outputTokens) info.outputTokens = windows.outputTokens;
  const retryAfter = retryAfterValue(rawHeaders["retry-after"], receivedAt, 15 * 60_000);
  if (retryAfter !== undefined) info.retryAfterMs = retryAfter;
  return info;
}

/** Parse Google Gemini 429 JSON bodies (RetryInfo.retryDelay & QuotaFailure.violations). */
export function rateLimitInfoFromGoogleBody(bodyText: string, receivedAt = Date.now()): ProviderRateLimitInfo | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  const root = Array.isArray(parsed) ? parsed[0] : parsed;
  const errObj = (root && typeof root === "object" ? (root as { error?: unknown }).error : undefined) as
    | { details?: Array<Record<string, unknown>> }
    | undefined;
  const details = Array.isArray(errObj?.details) ? errObj.details : [];
  if (!details.length) return undefined;

  const info: ProviderRateLimitInfo = { headers: {} };
  let hasData = false;
  for (const detail of details) {
    if (!detail || typeof detail !== "object") continue;
    if (typeof detail.retryDelay === "string") {
      const win = resetWindow(detail.retryDelay, receivedAt);
      if (win.resetAfterMs !== undefined) {
        info.retryAfterMs = win.resetAfterMs;
        info.requests = { ...(info.requests ?? {}), reset: detail.retryDelay, ...win };
        hasData = true;
      }
    }
    if (Array.isArray(detail.violations)) {
      for (const v of detail.violations as Array<Record<string, unknown>>) {
        const limitNum = Number(v?.quotaValue);
        const metric = String(v?.quotaMetric ?? "").toLowerCase();
        const isTokenMetric = metric.includes("token");
        const bucket = isTokenMetric ? (info.tokens ??= {}) : (info.requests ??= {});
        if (Number.isFinite(limitNum) && limitNum > 0) bucket.limit = limitNum;
        bucket.remaining = 0;
        hasData = true;
      }
    }
  }
  return hasData ? info : undefined;
}

function retryAfterValue(raw: string | undefined, now = Date.now(), capMs = 15 * 60_000): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(capMs, Math.max(0, seconds * 1000));
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.min(capMs, Math.max(0, at - now));
  return undefined;
}

function retryAfterMs(res: Response, capMs = Number.MAX_SAFE_INTEGER): number | undefined {
  return retryAfterValue(res.headers.get("retry-after") ?? undefined, Date.now(), capMs);
}

/** Abortable sleep; clears its timer and resolves early on OS wake when wakeEarly is true. */
function sleep(ms: number, signals: Array<AbortSignal | undefined>, wakeEarly = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const unsubWake = wakeEarly ? onSystemWake(() => { clearTimeout(timer); cleanup(); resolve(); }) : undefined;
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };
    const cleanup = () => {
      unsubWake?.();
      for (const s of signals) s?.removeEventListener("abort", onAbort);
    };
    for (const s of signals) s?.addEventListener("abort", onAbort, { once: true });
    if (signals.some((s) => s?.aborted)) onAbort();
  });
}

/**
 * fetch with transparent retry for transient provider failures (429, 5xx,
 * connection drops). Retryable responses are returned once attempts run out,
 * so callers keep their existing status/error reporting. Aborts are never
 * retried.
 */
export async function fetchWithRetry(
  input: string,
  init: RequestInit,
  opts: FetchRetryOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, opts.attempts ?? 6);
  const envBase = Number(process.env.CHORUX_RETRY_BASE_MS);
  const baseDelayMs = opts.baseDelayMs ?? (Number.isFinite(envBase) && envBase >= 0 ? envBase : 15_000);
  const maxDelayMs = opts.maxDelayMs ?? 240_000;

  const signals = [init.signal, opts.signal].filter((s): s is AbortSignal => Boolean(s));
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  const envHeadersTimeout = Number(process.env.CHORUX_HEADERS_TIMEOUT_MS);
  const headersTimeoutMs = Number.isFinite(envHeadersTimeout) && envHeadersTimeout >= 0 ? envHeadersTimeout : 300_000;

  const backoff = (attempt: number) =>
    Math.min(maxDelayMs, baseDelayMs * 2 ** attempt) + Math.random() * 400;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw abortError();
    let res: Response;
    const attemptAc = headersTimeoutMs > 0 ? new AbortController() : undefined;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    const onOuterAbort = () => attemptAc?.abort(signal?.reason ?? abortError());
    const unsubWake = attemptAc
      ? onSystemWake(() => {
          if (wakeTimer) return;
          wakeTimer = setTimeout(() => {
            attemptAc.abort(new DOMException("Model request stalled across system sleep.", "TimeoutError"));
          }, wakeGraceMs());
        })
      : undefined;
    if (attemptAc) {
      if (signal?.aborted) onOuterAbort();
      else signal?.addEventListener("abort", onOuterAbort, { once: true });
      headersTimer = setTimeout(() => {
        attemptAc.abort(new DOMException(`Model endpoint headers timed out after ${Math.round(headersTimeoutMs / 1000)}s.`, "TimeoutError"));
      }, headersTimeoutMs);
    }
    const requestInit = attemptAc ? { ...init, signal: attemptAc.signal }
      : (!signal || signal === init.signal ? init : { ...init, signal });
    try {
      res = await fetch(input, requestInit);
    } catch (err) {
      if (isAbortError(err, signal)) throw err;
      const failure = normalizeProviderFailure(err, attemptAc?.signal ?? signal);
      const recentWake = Date.now() - lastSystemWakeAt() < 25_000;
      if (failure.code === "connection_refused" && !recentWake) throw failure;
      if (failure.code !== "timeout" && failure.code !== "connection_refused" && !isRetryableError(err)) throw err;
      if (attempt === attempts - 1) {
        throw failure.code === "timeout" || failure.code === "connection_refused"
          ? failure
          : new ProviderFailure("unavailable", "Could not reach the model endpoint.");
      }
      console.warn(`[llm] transient request failure, retrying (${attempt + 1}/${attempts}): ${redact(err instanceof Error ? err.message : String(err))}`);
      const waitMs = backoff(attempt);
      opts.onRetry?.({ attempt: attempt + 1, attempts, waitMs, reason: failure.message });
      await sleep(waitMs, signals, true);
      continue;
    } finally {
      if (headersTimer) clearTimeout(headersTimer);
      if (wakeTimer) clearTimeout(wakeTimer);
      unsubWake?.();
      signal?.removeEventListener("abort", onOuterAbort);
    }

    // Capture quota state from every response, including failed and exhausted attempts.
    let rateLimit = rateLimitInfoFromHeaders(res.headers);
    if (!rateLimit && res.status === 429) {
      const bodyText = await res.clone().text().catch(() => "");
      if (bodyText) rateLimit = rateLimitInfoFromGoogleBody(bodyText);
    }
    if (rateLimit) opts.onRateLimit?.(rateLimit);

    if (!RETRYABLE_STATUS.has(res.status) || attempt === attempts - 1 || (res.status === 429 && opts.skipRetryOnRateLimit)) return res;

    const retryAfter = retryAfterMs(res);
    // Surface long quota/rate-limit windows immediately instead of sleeping for hours/days.
    if (retryAfter !== undefined && retryAfter > maxDelayMs) return res;

    // Release the socket before waiting and trying again.
    await res.body?.cancel().catch(() => {});
    const waitMs = retryAfter ?? backoff(attempt);
    console.warn(`[llm] ${res.status} from provider, retrying in ${Math.round(waitMs)}ms (${attempt + 1}/${attempts})`);
    opts.onRetry?.({ attempt: attempt + 1, attempts, waitMs, status: res.status });
    await sleep(waitMs, signals, true);
  }

  throw new Error("fetchWithRetry: attempts exhausted");
}

/* ------------------------------------------------------------------ */
/* Anthropic                                                           */
/* ------------------------------------------------------------------ */

export interface AnthropicConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
  profile?: ModelProfile;
}

export class AnthropicProvider implements LlmProvider {
  readonly id = "anthropic";
  readonly supportsVision = true;
  readonly profile: ModelProfile;
  constructor(private cfg: AnthropicConfig) {
    this.profile = cfg.profile ?? modelProfile({ protocol: "anthropic", model: cfg.model, baseUrl: cfg.baseUrl });
  }
  get model(): string { return this.cfg.model; }

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const maxTokens = Math.min(req.maxTokens ?? Math.max(8192, req.thinkingBudget + 8192), this.profile.maxOutput ?? Infinity);
    const thinkingBudget = req.thinkingBudget >= 1024 && maxTokens > 1024 ? Math.min(req.thinkingBudget, maxTokens - 1) : 0;
    const system = [req.systemStatic, req.systemDynamic]
      .filter((text) => text.trim().length > 0)
      .map((text) => ({ type: "text", text, cache_control: { type: "ephemeral" } }));
    const anthropicMessages = applyAnthropicHistoryCache(
      toAnthropicMessages(req.messages, this.profile.scope, this.profile.images !== "unsupported"),
    );
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      max_tokens: maxTokens,
      stream: true,
      temperature: thinkingBudget > 0 ? 1 : (req.temperature ?? 1),
      ...(system.length ? { system } : {}),
      messages: anthropicMessages,
      tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: normalizeObjectToolSchema(t.inputSchema) })),
    };
    if (thinkingBudget > 0) {
      body.thinking = { type: "enabled", budget_tokens: thinkingBudget };
      // Extended thinking requires temperature 1 and a larger max_tokens.
    }
    req.onReasoning?.(thinkingBudget > 0 ? `${thinkingBudget.toLocaleString("en-US")} thinking tokens` : "off");
    const res = await fetchWithRetry(`${this.cfg.baseUrl ?? "https://api.anthropic.com"}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.cfg.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
      body: JSON.stringify(body),
      signal: req.signal,
    }, { skipRetryOnRateLimit: req.skipRetryOnRateLimit, onRetry: req.onRetry, onRateLimit: req.onRateLimit });
    if (!res.ok) throw await readHttpFailure("Anthropic", res);

    const toolBuffers = new Map<number, { id: string; name: string; json: string }>();
    const signatures = new Map<number, string>();
    const progress = new StreamProgress();
    const markupFilter = new StreamMarkupFilter();
    let inputTokens = 0, outputTokens = 0, cachedTokens = 0, contextTokens = 0;
    let stopReason: string | undefined;

    for await (const ev of sseEvents(res, { idleTimeoutMs: req.idleTimeoutMs, signal: req.signal })) {
      let payload: any;
      try { payload = JSON.parse(ev.data); } catch { continue; }
      switch (payload.type) {
        case "message_start": {
          const rawInput = payload.message?.usage?.input_tokens ?? 0;
          cachedTokens = payload.message?.usage?.cache_read_input_tokens ?? 0;
          const cacheCreation = payload.message?.usage?.cache_creation_input_tokens ?? 0;
          contextTokens = rawInput + cachedTokens + cacheCreation;
          inputTokens = contextTokens;
          break;
        }
        case "content_block_start": {
          const cb = payload.content_block;
          if (cb?.type === "tool_use") toolBuffers.set(payload.index, { id: cb.id, name: cb.name, json: "" });
          if (cb?.type === "thinking") signatures.set(payload.index, "");
          break;
        }
        case "content_block_delta": {
          const d = payload.delta;
          if (d?.type === "text_delta") {
            const safeText = markupFilter.push(d.text);
            if (safeText) {
              yield* progress.take();
              yield { type: "text_delta", text: safeText };
            }
          } else if (d?.type === "thinking_delta") {
            yield* progress.take();
            yield { type: "thinking_delta", text: d.thinking };
          } else if (d?.type === "signature_delta") signatures.set(payload.index, d.signature ?? "");
          else if (d?.type === "input_json_delta") {
            const b = toolBuffers.get(payload.index);
            if (b) {
              yield* progress.take();
              b.json += d.partial_json;
            }
          }
          break;
        }
        case "content_block_stop": {
          const b = toolBuffers.get(payload.index);
          if (b) {
            yield* progress.take();
            let input: unknown = {};
            try { input = b.json ? JSON.parse(b.json) : {}; }
            catch { throw new ProviderFailure("invalid_response", "Anthropic returned malformed tool arguments."); }
            yield { type: "tool_call", id: b.id, name: b.name, input };
            toolBuffers.delete(payload.index);
          }
          const signature = signatures.get(payload.index);
          if (signature) {
            yield* progress.take();
            yield { type: "thinking_signature", signature };
          }
          signatures.delete(payload.index);
          break;
        }
        case "message_delta": {
          outputTokens = payload.usage?.output_tokens ?? outputTokens;
          if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
          break;
        }
        case "error": {
          throw streamingFailure(payload.error, "Anthropic reported a streaming error.");
        }
      }
    }
    const { tailText, leakedMarkup } = markupFilter.finish();
    if (tailText) {
      yield* progress.take();
      yield { type: "text_delta", text: tailText };
    }
    if (req.tools.length > 0 && leakedMarkup) {
      const dsmlCalls = parseDsmlToolCalls(leakedMarkup);
      for (const c of dsmlCalls) {
        yield* progress.take();
        yield { type: "tool_call", id: c.id, name: c.name, input: c.input };
      }
      if (dsmlCalls.length > 0 && (!stopReason || stopReason === "end_turn")) {
        stopReason = "tool_use";
      }
    }
    if (inputTokens || outputTokens) yield { type: "usage", inputTokens, outputTokens, cachedTokens, contextTokens: contextTokens || inputTokens };
    if (!stopReason || toolBuffers.size) throw new ProviderFailure("partial_response", "Anthropic closed the response before it completed.");
    yield { type: "done", stopReason };
  }
}

const IMAGE_OMITTED_TEXT = "[Image omitted: current model does not support image input.]";
const TOOL_IMAGE_OMITTED_TEXT = "[Image output omitted: current model does not support image input.]";

function formatToolCallFallback(block: Extract<LlmBlock, { type: "tool_call" }>): string {
  const args = typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {});
  return `[Previous tool call ${block.name}: ${args.slice(0, 2000)}]`;
}

function formatToolResultFallback(block: Extract<LlmBlock, { type: "tool_result" }>): string {
  return `[Previous tool result ${block.name}]\n${(block.content || "(no output)").slice(0, 60_000)}`;
}

/** Filters incompatible thinking/image blocks, coalesces same-role turns, and degrades unpaired tool blocks to text. */
function sanitizeLlmMessages(
  messages: LlmMessage[],
  opts: { supportsImages: boolean; keepThinking: (block: ThinkingPart) => boolean },
): LlmMessage[] {
  const merged: LlmMessage[] = [];
  for (const m of messages) {
    const blocks: LlmBlock[] = [];
    for (const b of m.content) {
      if (b.type === "text") {
        if (b.text.trim().length > 0 || b.providerState) blocks.push(b);
      } else if (b.type === "thinking") {
        if (opts.keepThinking(b)) blocks.push(b);
      } else if (b.type === "image") {
        blocks.push(opts.supportsImages ? b : { type: "text", text: IMAGE_OMITTED_TEXT });
      } else if (b.type === "tool_call") {
        blocks.push(b);
      } else if (b.type === "tool_result") {
        if (opts.supportsImages) {
          blocks.push(b);
        } else {
          const content = b.images?.length ? `${b.content}\n${TOOL_IMAGE_OMITTED_TEXT}`.trimStart() : b.content;
          blocks.push({ ...b, images: undefined, content });
        }
      }
    }
    if (!blocks.length) continue;
    const last = merged.at(-1);
    if (last && last.role === m.role) last.content.push(...blocks);
    else merged.push({ role: m.role, content: blocks });
  }

  const pairedCallIds = new Map<number, Set<string>>();
  const pairedResultIds = new Map<number, Set<string>>();
  for (let i = 0; i < merged.length - 1; i++) {
    const cur = merged[i];
    const next = merged[i + 1];
    if (cur.role !== "assistant" || next.role !== "user") continue;
    const callIds = new Set(cur.content.flatMap((b) => (b.type === "tool_call" ? [b.id] : [])));
    if (!callIds.size) continue;
    const matched = new Set<string>();
    for (const b of next.content) {
      if (b.type === "tool_result" && callIds.has(b.id)) matched.add(b.id);
    }
    if (matched.size) {
      pairedCallIds.set(i, matched);
      pairedResultIds.set(i + 1, matched);
    }
  }

  return merged.map((m, i) => {
    const seenCalls = new Set<string>();
    const seenResults = new Set<string>();
    const content: LlmBlock[] = [];
    for (const b of m.content) {
      if (b.type === "tool_call") {
        if (pairedCallIds.get(i)?.has(b.id) && !seenCalls.has(b.id)) {
          seenCalls.add(b.id);
          content.push(b);
        } else {
          content.push({ type: "text", text: formatToolCallFallback(b) });
        }
      } else if (b.type === "tool_result") {
        if (pairedResultIds.get(i)?.has(b.id) && !seenResults.has(b.id)) {
          seenResults.add(b.id);
          content.push(b);
        } else {
          content.push({ type: "text", text: formatToolResultFallback(b) });
          for (const img of b.images ?? []) content.push({ type: "image", ...img });
        }
      } else {
        content.push(b);
      }
    }
    return { role: m.role, content };
  });
}

function toAnthropicMessages(messages: LlmMessage[], scope: string, supportsImages = true): unknown[] {
  const cleaned = sanitizeLlmMessages(messages, {
    supportsImages,
    keepThinking: (b) => Boolean(b.signature && b.providerScope === scope),
  });
  if (cleaned[0]?.role === "assistant") {
    cleaned.unshift({ role: "user", content: [{ type: "text", text: "(session resumed)" }] });
  }
  const out: unknown[] = [];
  for (const m of cleaned) {
    const ordered = m.role === "user"
      ? [...m.content.filter((b) => b.type === "tool_result"), ...m.content.filter((b) => b.type !== "tool_result")]
      : m.content;
    const content = ordered.flatMap((b): unknown[] => {
      if (b.type === "text") return [{ type: "text", text: b.text }];
      if (b.type === "image") return [{ type: "image", source: { type: "base64", media_type: b.mediaType, data: b.data } }];
      if (b.type === "thinking") return [{ type: "thinking", thinking: b.text, signature: b.signature }];
      if (b.type === "tool_call") return [{ type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} }];
      const blocks: unknown[] = [];
      if (b.content) blocks.push({ type: "text", text: b.content });
      for (const img of b.images ?? []) blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
      if (!blocks.length) blocks.push({ type: "text", text: "(no output)" });
      return [{ type: "tool_result", tool_use_id: b.id, content: blocks, is_error: b.isError }];
    });
    if (content.length) out.push({ role: m.role, content });
  }
  return out;
}

type AnthropicWireMessage = { role: string; content: Array<Record<string, unknown>> };

function markLastCacheableBlock(msg: AnthropicWireMessage | undefined): boolean {
  if (!msg || !Array.isArray(msg.content)) return false;
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const block = msg.content[i];
    if (block?.type === "thinking" || block?.type === "redacted_thinking") continue;
    msg.content[i] = { ...block, cache_control: { type: "ephemeral" } };
    return true;
  }
  return false;
}

/** Place rolling ephemeral breakpoints on history so Anthropic caches across multi-turn runs (<=2 history + <=2 system = <=4 total). */
function applyAnthropicHistoryCache(messages: unknown[]): unknown[] {
  const list = messages as AnthropicWireMessage[];
  if (list.length < 2) return messages;
  const copy = list.map((m) => ({ ...m, content: [...m.content] }));
  markLastCacheableBlock(copy[copy.length - 2]);
  if (copy.length >= 4) {
    markLastCacheableBlock(copy[copy.length - 1]);
  }
  return copy;
}

/* ------------------------------------------------------------------ */
/* OpenAI-compatible (OpenAI, DeepSeek, OpenRouter, local)             */
/* ------------------------------------------------------------------ */

export type OpenAIApiMode = "chat_completions" | "responses";

export interface OpenAICompatConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
  /** DeepSeek/OpenAI automatic prompt caching key. */
  promptCacheKey?: string;
  /** Defaults to the existing Chat Completions wire protocol. */
  apiMode?: OpenAIApiMode;
  profile?: ModelProfile;
}

export class OpenAICompatProvider implements LlmProvider {
  readonly id = "openai";
  readonly profile: ModelProfile;
  constructor(private cfg: OpenAICompatConfig) {
    this.profile = cfg.profile ?? modelProfile({ protocol: "openai", model: cfg.model, baseUrl: cfg.baseUrl, apiMode: cfg.apiMode });
  }
  get supportsVision(): boolean { return this.profile.images === "supported"; }
  get model(): string { return this.cfg.model; }

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const baseUrl = this.cfg.baseUrl ?? "https://api.openai.com/v1";
    const isOpenCode = /opencode\.ai/i.test(baseUrl);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(!isOpenCode || (this.cfg.apiKey && this.cfg.apiKey !== "local")
        ? { authorization: `Bearer ${this.cfg.apiKey}` }
        : {}),
    };
    // OpenCode Go/Zen requires a stable session header shaped as session-<uuid>.
    if (isOpenCode) {
      const h = createHash("sha256").update(req.sessionId ?? randomUUID()).digest("hex");
      const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
      headers["x-opencode-session"] = `session-${uuid}`;
      headers["x-session-affinity"] = `session-${uuid}`;
    }

    const apiMode = this.profile.mode;
    const level = reasoningLevel(this.profile, req.effort, req.chatGptReasoning);
    const maxOutput = Math.min(req.maxTokens ?? this.cfg.maxTokens ?? Infinity, this.profile.maxOutput ?? Infinity);
    const cacheKey = this.cfg.promptCacheKey ?? (this.profile.wire === "openai" ? req.promptCacheKey : undefined);
    req.onReasoning?.(level ?? "provider default");
    let body: Record<string, unknown>;
    if (apiMode === "responses") {
      const cacheStableInstructions = this.profile.wire === "openai" && /^gpt-6\.2-(?:astra|sol)(?:-|$)/.test(this.model);
      const instructions = (cacheStableInstructions ? [req.systemDynamic] : [req.systemStatic, req.systemDynamic]).filter(Boolean).join("\n\n");
      const input = toResponsesInput(req.messages, { scope: this.profile.scope, supportsImages: this.profile.images !== "unsupported" });
      if (cacheStableInstructions && req.systemStatic) input.unshift({
        role: "developer", content: [responseInputText(req.systemStatic)],
      });
      body = {
        model: this.cfg.model,
        input,
        stream: true,
        ...(this.profile.wire === "openai" ? { store: false } : {}),
        ...(req.tools.length ? {
          tools: req.tools.map((t) => ({
            type: "function", name: t.name, description: t.description, parameters: normalizeObjectToolSchema(t.inputSchema), strict: false,
          })),
          tool_choice: "auto",
        } : {}),
        ...(instructions ? { instructions } : {}),
        ...(level ? { reasoning: { effort: level } } : {}),
      };
      if (Number.isFinite(maxOutput)) body.max_output_tokens = maxOutput;
      if (this.profile.wire === "openai" && level && level !== "none") {
        body.reasoning = { effort: level, summary: "auto" };
        body.include = ["reasoning.encrypted_content"];
      }
    } else {
      const deepseekCompatThinking = this.profile.wire === "compatible"
        && /(?:^|\/)deepseek-(?:v4|v3\.2|r1|reasoner)/i.test(this.cfg.model)
        && /(?:opencode\.ai|deepseek\.com|openrouter\.ai|fireworks\.ai|together\.xyz|nvidia\.com)/i.test(baseUrl);
      const deepseekReasoningActive = this.profile.wire === "deepseek"
        ? level !== "none"
        : deepseekCompatThinking && req.effort !== "standard";
      const scope = deepseekReasoningActive && req.tools.length ? this.profile.scope : undefined;
      const openRouterCachedModel = /openrouter\.ai/i.test(baseUrl) && /claude|anthropic|gemini/i.test(this.cfg.model);
      const systemMessages = [req.systemStatic, req.systemDynamic]
        .filter((s) => s.trim().length > 0)
        .map((content) => ({
          role: "system",
          content: openRouterCachedModel
            ? [{ type: "text", text: content, cache_control: { type: "ephemeral" } }]
            : content,
        }));
      const chatMessages = toOpenAIMessages(req.messages, { reasoningScope: scope, supportsImages: this.profile.images !== "unsupported" });
      if (openRouterCachedModel) applyOpenRouterUserCache(chatMessages);
      body = {
        model: this.cfg.model,
        messages: [
          ...systemMessages,
          ...chatMessages,
        ],
        stream: true,
        stream_options: { include_usage: true },
        ...(req.tools.length ? {
          tools: req.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: normalizeObjectToolSchema(t.inputSchema) },
          })),
          tool_choice: "auto",
        } : {}),
      };
      if (Number.isFinite(maxOutput)) {
        body[this.profile.wire === "openai" ? "max_completion_tokens" : "max_tokens"] = maxOutput;
      }
      if (this.profile.wire === "deepseek") {
        body.thinking = { type: level === "none" ? "disabled" : "enabled" };
      } else if (deepseekCompatThinking && !req.chatGptReasoning) {
        body.thinking = { type: req.effort === "standard" ? "disabled" : "enabled" };
      }
      if (level && (this.profile.wire !== "deepseek" || level !== "none")) body.reasoning_effort = level;
    }
    const fixedTemperature = this.profile.wire === "openai" && /^(?:o[134]|gpt-[56])/.test(this.model);
    if (!level && !fixedTemperature && req.temperature !== undefined) body.temperature = req.temperature;
    if (cacheKey) body.prompt_cache_key = cacheKey;

    const res = await fetchWithRetry(`${baseUrl}/${apiMode === "responses" ? "responses" : "chat/completions"}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    }, { skipRetryOnRateLimit: req.skipRetryOnRateLimit, onRetry: req.onRetry, onRateLimit: req.onRateLimit });
    if (!res.ok) throw await readHttpFailure("Model endpoint", res);
    if (apiMode === "responses") {
      yield* streamOpenAIResponses(res, false, { idleTimeoutMs: req.idleTimeoutMs, signal: req.signal });
      return;
    }

    const calls = new Map<number, { id: string; name: string; args: string }>();
    const progress = new StreamProgress();
    const markupFilter = new StreamMarkupFilter();
    let finish: string | undefined;
    let doneMarker = false;
    let lastUsage: { inputTokens: number; outputTokens: number; cachedTokens: number; contextTokens: number } | undefined;

    for await (const ev of sseEvents(res, { idleTimeoutMs: req.idleTimeoutMs, signal: req.signal })) {
      if (ev.data === "[DONE]") { doneMarker = true; break; }
      let p: any;
      try { p = JSON.parse(ev.data); } catch { continue; }
      if (p.error) throw streamingFailure(p.error, "The provider reported a streaming error.");
      if (p.usage) {
        // Providers like DeepSeek/OpenAI-compat sometimes send cumulative usage on intermediate chunks;
        // retain the latest snapshot and emit a single usage event once the stream finishes.
        lastUsage = {
          inputTokens: p.usage.prompt_tokens ?? 0,
          outputTokens: p.usage.completion_tokens ?? 0,
          cachedTokens: p.usage.prompt_cache_hit_tokens ?? p.usage.prompt_tokens_details?.cached_tokens ?? 0,
          contextTokens: p.usage.prompt_tokens ?? 0,
        };
      }
      const choice = p.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      if (d.content) {
        const safeText = markupFilter.push(d.content);
        if (safeText) {
          yield* progress.take();
          yield { type: "text_delta", text: safeText };
        }
      }
      if (d.reasoning_content) {
        yield* progress.take();
        yield { type: "thinking_delta", text: d.reasoning_content };
      }
      if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
        yield* progress.take();
        for (const tc of d.tool_calls) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: "", args: "" };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (!finish && !doneMarker) throw new ProviderFailure("partial_response", "The model connection closed before completing its response.");
    const { tailText, leakedMarkup } = markupFilter.finish();
    if (tailText) {
      yield* progress.take();
      yield { type: "text_delta", text: tailText };
    }
    const completeToolBatch = finish === "tool_calls" || finish === "function_call" || (!finish && doneMarker);
    const nativeCalls = completeToolBatch ? [...calls].sort(([left], [right]) => left - right) : [];
    for (const [, c] of nativeCalls) {
      if (!c.name) throw new ProviderFailure("invalid_response", "The provider returned an incomplete tool call.");
      yield* progress.take();
      let input: unknown = {};
      try { input = c.args ? JSON.parse(c.args) : {}; }
      catch { throw new MalformedToolArguments(); }
      yield { type: "tool_call", id: c.id, name: c.name, input };
    }
    if (nativeCalls.length === 0 && req.tools.length > 0 && leakedMarkup) {
      const dsmlCalls = parseDsmlToolCalls(leakedMarkup);
      for (const c of dsmlCalls) {
        yield* progress.take();
        yield { type: "tool_call", id: c.id, name: c.name, input: c.input };
      }
      if (dsmlCalls.length > 0) finish = "tool_calls";
    }
    if (lastUsage) {
      yield { type: "usage", ...lastUsage };
    }
    yield { type: "done", stopReason: finish ?? "stop" };
  }
}

function responseInputText(text: string): { type: "input_text"; text: string } {
  return { type: "input_text", text };
}

function responseInputImage(image: LlmImage): { type: "input_image"; image_url: string } {
  return { type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}` };
}

function responsesUsage(usage: any): LlmStreamEvent | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const inputTokens = Number(usage.input_tokens) || 0;
  return {
    type: "usage",
    inputTokens,
    outputTokens: Number(usage.output_tokens) || 0,
    cachedTokens: Number(usage.input_tokens_details?.cached_tokens) || 0,
    // Unlike total_tokens, input_tokens excludes this completion's output.
    contextTokens: inputTokens,
  };
}

/** Parse the Responses API's terminal event rather than treating EOF as success. */
const CHATGPT_RESPONSES_URL = "https://api.openai.com/v1/responses";
const CHATGPT_TOOL_NAMESPACE = "chorux";
export const CHATGPT_REASONING_SIGNATURE = "chorux:chatgpt:";

async function chatGptRequestError(response: Response): Promise<ProviderFailure> {
  const body = await response.json().catch(() => null) as { error?: { code?: unknown; param?: unknown } } | null;
  const identifier = (value: unknown) => typeof value === "string" && /^[a-z0-9_\-.\[\]]{1,120}$/i.test(value) ? value : undefined;
  const code = identifier(body?.error?.code);
  const param = identifier(body?.error?.param);
  const requestId = identifier(response.headers.get("x-request-id"));
  const detail = [`HTTP ${response.status}`, code, param, requestId && `request ${requestId}`].filter(Boolean).join(" · ");
  if (response.status === 429) return httpFailure("ChatGPT", response.status, `ChatGPT usage is limited. Review plan and app limits in ChatGPT settings. (${detail})`);
  if (code === "subscription_sharing_user_not_eligible") return httpFailure("ChatGPT", response.status, `This ChatGPT account or workspace is ineligible for plan usage. (${detail})`);
  if (response.status === 401 || response.status === 403) return httpFailure("ChatGPT", response.status, `ChatGPT declined this request. Check plan access in Settings → Connections. (${detail})`);
  return httpFailure("ChatGPT", response.status, `ChatGPT could not start the response. (${detail})`);
}

export class ChatGptPlanProvider implements LlmProvider {
  readonly id = "chatgpt";
  readonly supportsVision = true;
  readonly model: string;
  readonly profile: ModelProfile;

  constructor(
    private readonly entry: ChatGptModel,
    private readonly token: (rejected?: string) => Promise<string>,
    private readonly connectionId: string,
  ) {
    this.model = entry.id;
    this.profile = modelProfile({ protocol: "chatgpt", model: entry.id, connectionId, reasoning: entry.reasoning });
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const effort = reasoningLevel(this.profile, req.effort, req.chatGptReasoning);
    req.onReasoning?.(effort ?? "provider default");
    const signaturePrefix = `${CHATGPT_REASONING_SIGNATURE}${this.connectionId}:`;
    const instructions = [req.systemStatic, req.systemDynamic].filter(Boolean).join("\n\n");
    const body = JSON.stringify({
      model: this.model,
      input: toResponsesInput(req.messages, { chatGptSignaturePrefix: signaturePrefix, scope: this.profile.scope, supportsImages: this.profile.images !== "unsupported" }),
      instructions,
      stream: true,
      store: false,
      ...(effort && this.entry.reasoning.includes(effort) ? { reasoning: { effort } } : {}),
      include: ["reasoning.encrypted_content"],
      ...(req.tools.length ? {
        tools: [{
          type: "namespace", name: CHATGPT_TOOL_NAMESPACE, description: "Chorux workspace tools",
          tools: req.tools.map((tool) => ({
            type: "function", name: tool.name, description: tool.description, parameters: normalizeObjectToolSchema(tool.inputSchema), strict: false,
          })),
        }],
        tool_choice: "auto",
      } : {}),
    });
    const send = (token: string) => fetchWithRetry(CHATGPT_RESPONSES_URL, {
      method: "POST", body, signal: req.signal, redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
    }, { attempts: 2, skipRetryOnRateLimit: true, onRetry: req.onRetry, onRateLimit: req.onRateLimit });
    const token = await this.token();
    let response = await send(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      response = await send(await this.token(token));
    }
    if (!response.ok) throw await chatGptRequestError(response);

    for await (const event of streamOpenAIResponses(response, true, { idleTimeoutMs: req.idleTimeoutMs, signal: req.signal })) {
      yield event.type === "thinking_signature" ? { ...event, signature: signaturePrefix + event.signature } : event;
    }
  }
}

async function* streamOpenAIResponses(res: Response, strictCompletion = false, sseOpts?: SseOptions): AsyncGenerator<LlmStreamEvent> {
  type CallBuffer = { id: string; itemId?: string; name: string; args: string };
  const calls = new Map<number | string, CallBuffer>();
  const seenText = new Map<string, string>();
  const seenThinking = new Map<string, string>();
  const seenSignatures = new Set<string>();
  const progress = new StreamProgress();
  let terminal = false;
  let sawDoneMarker = false;
  let stopReason = "stop";

  const deltaEvents = (
    text: string,
    key: string,
    seen: Map<string, string>,
    type: "text_delta" | "thinking_delta",
  ): LlmStreamEvent[] => {
    if (!text) return [];
    seen.set(key, (seen.get(key) ?? "") + text);
    const event: LlmStreamEvent = type === "thinking_delta" ? { type, text } : { type, text };
    return [...progress.take(), event];
  };
  const fullTextEvents = (
    text: unknown,
    key: string,
    seen: Map<string, string>,
    type: "text_delta" | "thinking_delta" = "text_delta",
  ): LlmStreamEvent[] => {
    if (typeof text !== "string" || !text || seen.get(key) === text) return [];
    const prior = seen.get(key) ?? "";
    return deltaEvents(text.startsWith(prior) ? text.slice(prior.length) : text, key, seen, type);
  };
  const eventKey = (payload: any): string =>
    typeof payload.item_id === "string" ? payload.item_id : `output:${payload.output_index ?? payload.content_index ?? 0}`;

  const upsertCall = (payload: any, item?: any): [number | string, CallBuffer] => {
    const outputIndex = typeof payload.output_index === "number" ? payload.output_index : undefined;
    const itemId = typeof item?.id === "string" ? item.id : typeof payload.item_id === "string" ? payload.item_id : undefined;
    const existingKey = itemId ? [...calls].find(([, call]) => call.itemId === itemId)?.[0] : undefined;
    const key = existingKey ?? outputIndex ?? (itemId ? `item:${itemId}` : `output:${calls.size}`);
    const call = calls.get(key) ?? { id: itemId ?? `call_${key}`, itemId, name: "", args: "" };
    if (typeof item?.call_id === "string") call.id = item.call_id;
    else if (typeof payload.call_id === "string") call.id = payload.call_id;
    if (itemId) call.itemId = itemId;
    if (typeof item?.name === "string") call.name = item.name;
    else if (typeof payload.name === "string") call.name = payload.name;
    if (typeof item?.arguments === "string") call.args = item.arguments;
    calls.set(key, call);
    return [key, call];
  };
  const completedCalls = (): LlmStreamEvent[] => {
    const ordered = [...calls].sort(([a], [b]) => typeof a === "number" && typeof b === "number" ? a - b : 0);
    return ordered.map(([, call]) => {
      if (!call.name || !call.id) throw new ProviderFailure("invalid_response", "OpenAI Responses returned an incomplete tool call.");
      let input: unknown;
      try { input = JSON.parse(call.args || "{}"); }
      catch { throw new MalformedToolArguments("The Responses endpoint returned malformed tool arguments."); }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ProviderFailure("invalid_response", `OpenAI Responses returned non-object arguments for ${call.name}.`);
      }
      return { type: "tool_call", id: call.id, name: call.name, input };
    });
  };
  const outputItemEvents = (item: any, index?: number): LlmStreamEvent[] => {
    if (!item || typeof item !== "object") return [];
    const key = typeof item.id === "string" ? item.id : `output:${index ?? 0}`;
    if (item.type === "function_call") {
      upsertCall({ output_index: index }, item);
      return progress.take();
    }
    if (item.type === "message" && Array.isArray(item.content)) {
      return item.content.flatMap((part: any) => {
        if (part?.type === "output_text") return fullTextEvents(part.text, key, seenText);
        if (part?.type === "refusal") return fullTextEvents(part.refusal, key, seenText);
        return [];
      });
    }
    if (item.type === "reasoning") {
      const events: LlmStreamEvent[] = [];
      for (const part of Array.isArray(item.summary) ? item.summary : []) {
        if (part?.type === "summary_text") events.push(...fullTextEvents(part.text, key, seenThinking, "thinking_delta"));
      }
      if (typeof item.encrypted_content === "string" && item.encrypted_content && !seenSignatures.has(item.encrypted_content)) {
        seenSignatures.add(item.encrypted_content);
        events.push(...progress.take(), { type: "thinking_signature", signature: item.encrypted_content });
      }
      return events;
    }
    return [];
  };

  for await (const ev of sseEvents(res, sseOpts)) {
    if (ev.data === "[DONE]") {
      sawDoneMarker = true;
      break;
    }
    let payload: any;
    try { payload = JSON.parse(ev.data); } catch { continue; }
    switch (payload.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        yield* deltaEvents(typeof payload.delta === "string" ? payload.delta : "", eventKey(payload), seenText, "text_delta");
        break;
      case "response.output_text.done":
        yield* fullTextEvents(payload.text, eventKey(payload), seenText);
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        yield* deltaEvents(typeof payload.delta === "string" ? payload.delta : "", eventKey(payload), seenThinking, "thinking_delta");
        break;
      case "response.reasoning_summary_text.done":
        yield* fullTextEvents(payload.text, eventKey(payload), seenThinking, "thinking_delta");
        break;
      case "response.reasoning_summary_part.done":
        yield* fullTextEvents(payload.part?.text, eventKey(payload), seenThinking, "thinking_delta");
        break;
      case "response.output_item.added": {
        if (payload.item?.type === "function_call") {
          upsertCall(payload, payload.item);
          yield* progress.take();
        }
        break;
      }
      case "response.function_call_arguments.delta": {
        const [, call] = upsertCall(payload);
        if (typeof payload.delta === "string" && payload.delta) {
          yield* progress.take();
          call.args += payload.delta;
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const [, call] = upsertCall(payload);
        if (typeof payload.arguments === "string") call.args = payload.arguments;
        break;
      }
      case "response.output_item.done":
        yield* outputItemEvents(payload.item, payload.output_index);
        break;
      case "response.completed":
      case "response.incomplete": {
        const response = payload.response ?? {};
        if (strictCompletion && (payload.type !== "response.completed"
          || (response.status && response.status !== "completed") || response.error)) {
          throw new ProviderFailure("partial_response", "ChatGPT ended the response before it completed.");
        }
        if (response.status === "failed" || response.error) {
          throw streamingFailure(response.error, `OpenAI Responses stream error: ${response.error?.message ?? "response failed"}`);
        }
        for (const [index, item] of (Array.isArray(response.output) ? response.output : []).entries()) {
          yield* outputItemEvents(item, index);
        }
        const incomplete = payload.type === "response.incomplete" || response.status === "incomplete";
        if (!incomplete && calls.size) yield* completedCalls();
        const usage = responsesUsage(response.usage);
        if (usage) yield usage;
        if (incomplete) {
          stopReason = response.incomplete_details?.reason === "max_output_tokens" ? "length" : "incomplete";
        } else {
          stopReason = calls.size ? "tool_use" : "stop";
        }
        terminal = true;
        break;
      }
      case "response.failed":
        throw streamingFailure(payload.response?.error, `OpenAI Responses stream error: ${payload.response?.error?.message ?? payload.message ?? "response failed"}`);
      case "error":
        throw streamingFailure(payload.error ?? payload, `OpenAI Responses stream error: ${payload.message ?? payload.error?.message ?? "response failed"}`);
    }
    if (terminal) break;
  }

  if (!terminal) {
    if (strictCompletion || !sawDoneMarker) throw new ProviderFailure("partial_response", "OpenAI Responses stream ended before a terminal event");
    if (calls.size) {
      throw new ProviderFailure("partial_response", "OpenAI Responses stream ended before a terminal event for tool calls.");
    }
  }
  yield { type: "done", stopReason };
}

function toResponsesInput(
  messages: LlmMessage[],
  options: { scope: string; chatGptSignaturePrefix?: string; supportsImages?: boolean },
): unknown[] {
  const { scope, chatGptSignaturePrefix, supportsImages = true } = options;
  const cleaned = sanitizeLlmMessages(messages, {
    supportsImages,
    keepThinking: (block) => (chatGptSignaturePrefix
      ? Boolean(block.signature?.startsWith(chatGptSignaturePrefix) && (!block.providerScope || block.providerScope === scope))
      : Boolean(block.providerScope === scope && block.signature)),
  });
  const out: unknown[] = [];
  for (const message of cleaned) {
    let content: unknown[] = [];
    const flushContent = () => {
      if (content.length) out.push({ role: message.role, content });
      content = [];
    };
    for (const block of message.content) {
      if (block.type === "text") {
        content.push(responseInputText(block.text));
      } else if (block.type === "image") {
        content.push(responseInputImage(block));
      } else if (block.type === "thinking") {
        const signature = chatGptSignaturePrefix ? block.signature?.slice(chatGptSignaturePrefix.length) : block.signature;
        flushContent();
        out.push({
          type: "reasoning",
          summary: block.text ? [{ type: "summary_text", text: block.text }] : [],
          ...(signature ? { encrypted_content: signature } : {}),
        });
      } else if (block.type === "tool_call") {
        flushContent();
        out.push({
          type: "function_call", call_id: block.id, name: block.name,
          ...(chatGptSignaturePrefix ? { namespace: CHATGPT_TOOL_NAMESPACE } : {}),
          arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
        });
      } else if (block.type === "tool_result") {
        flushContent();
        const text = (block.content || "(no output)").slice(0, 60_000);
        const images = (block.images ?? []).map(responseInputImage);
        out.push({
          type: "function_call_output", call_id: block.id,
          output: images.length ? [responseInputText(text), ...images] : text,
        });
      }
    }
    flushContent();
  }
  return out;
}

function toOpenAIMessages(
  messages: LlmMessage[],
  options: { reasoningScope?: string; supportsImages?: boolean } = {},
): unknown[] {
  const { reasoningScope, supportsImages = true } = options;
  const cleaned = sanitizeLlmMessages(messages, {
    supportsImages,
    keepThinking: (b) => Boolean(reasoningScope && b.providerScope === reasoningScope),
  });
  const out: unknown[] = [];
  for (const m of cleaned) {
    const textParts: string[] = [];
    const images: Array<{ type: "image_url"; image_url: { url: string } }> = [];
    const toolCalls: unknown[] = [];
    let reasoning = "";
    const toolImages: Array<{ name: string; image: LlmImage }> = [];
    for (const b of m.content) {
      if (b.type === "text") textParts.push(b.text);
      else if (b.type === "thinking") reasoning += b.text;
      else if (b.type === "image") images.push({ type: "image_url", image_url: { url: `data:${b.mediaType};base64,${b.data}` } });
      else if (b.type === "tool_call") {
        toolCalls.push({
          id: b.id, type: "function",
          function: { name: b.name, arguments: typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {}) },
        });
      } else if (b.type === "tool_result") {
        const content = b.content || "(no output)";
        out.push({ role: "tool", tool_call_id: b.id, content: content.slice(0, 60_000) });
        for (const image of b.images ?? []) toolImages.push({ name: b.name, image });
      }
    }
    if (m.role === "assistant") {
      if (!textParts.length && !toolCalls.length && !reasoning) continue;
      out.push({
        role: "assistant",
        content: textParts.join("\n") || (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        ...(reasoningScope ? { reasoning_content: reasoning } : {}),
      });
    } else if (toolImages.length || textParts.length || images.length) {
      if (toolImages.length || images.length) {
        out.push({
          role: "user",
          content: [
            ...toolImages.flatMap(({ name, image }) => [
              { type: "text", text: `Image output from ${name}:` },
              { type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } },
            ]),
            ...(textParts.length ? [{ type: "text", text: textParts.join("\n") }] : []),
            ...images,
          ],
        });
      } else {
        out.push({ role: "user", content: textParts.join("\n") });
      }
    }
  }
  return out;
}

function applyOpenRouterUserCache(messages: unknown[]): void {
  const list = messages as Array<{ role?: string; content?: unknown }>;
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (msg?.role !== "user") continue;
    if (typeof msg.content === "string" && msg.content.trim().length > 0) {
      msg.content = [{ type: "text", text: msg.content, cache_control: { type: "ephemeral" } }];
      return;
    }
    if (Array.isArray(msg.content)) {
      const parts = msg.content as Array<Record<string, unknown>>;
      for (let j = parts.length - 1; j >= 0; j--) {
        if (parts[j]?.type === "text") {
          parts[j] = { ...parts[j], cache_control: { type: "ephemeral" } };
          return;
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Mock provider (offline demo + deterministic tests)                  */
/* ------------------------------------------------------------------ */

export interface MockTurn {
  text?: string;
  thinking?: string;
  toolCalls?: Array<{ id?: string; name: string; input: unknown }>;
  usage?: { inputTokens: number; outputTokens: number };
}

export class MockProvider implements LlmProvider {
  readonly id = "mock";
  readonly supportsVision = true;
  private call = 0;
  constructor(
    public readonly model = "mock-chorux-1",
    private script?: MockTurn[],
  ) {}

  async *stream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
    const turn = this.script?.[this.call] ?? (this.script ? undefined : demoTurn(req, this.call));
    this.call++;
    const progress = new StreamProgress();
    if (!turn) {
      yield* progress.take();
      yield { type: "text_delta", text: "(mock provider has no more scripted turns)" };
      yield { type: "done", stopReason: "stop" };
      return;
    }
    if (turn.thinking) {
      yield* progress.take();
      yield { type: "thinking_delta", text: turn.thinking };
    }
    const text = turn.text ?? "";
    for (let i = 0; i < text.length; i += 24) {
      yield* progress.take();
      yield { type: "text_delta", text: text.slice(i, i + 24) };
      await new Promise((r) => setTimeout(r, 1));
    }
    for (const [i, tc] of (turn.toolCalls ?? []).entries()) {
      yield* progress.take();
      yield { type: "tool_call", id: tc.id ?? `call_mock_${req.messages.length}_${this.call}_${i}`, name: tc.name, input: tc.input };
    }
    yield {
      type: "usage",
      inputTokens: turn.usage?.inputTokens ?? Math.ceil(JSON.stringify(req.messages).length / 4),
      outputTokens: turn.usage?.outputTokens ?? Math.ceil(text.length / 4),
    };
    yield { type: "done", stopReason: turn.toolCalls?.length ? "tool_use" : "stop" };
  }

  reset(): void { this.call = 0; }
}

/** Deterministic offline demo: handles scoped demo/verifier flows without fabricating unrelated results. */
function demoTurn(req: LlmRequest, _call: number): MockTurn {
  let lastPromptIndex = -1;
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i];
    if (m.role === "user" && m.content.some((b) => b.type === "text" && !b.text.startsWith("<system-reminder>"))) {
      lastPromptIndex = i;
      break;
    }
  }
  const lastUser = lastPromptIndex >= 0 ? req.messages[lastPromptIndex] : undefined;
  const text = lastUser?.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n") ?? "";
  const turnToolResults = (lastPromptIndex >= 0 ? req.messages.slice(lastPromptIndex + 1) : req.messages)
    .flatMap((m) => m.content.filter((b) => b.type === "tool_result")) as Array<{
    type: "tool_result";
    name: string;
    content: string;
    isError?: boolean;
  }>;
  const succeededTools = turnToolResults.filter((t) => !t.isError);
  const failedTools = turnToolResults.filter((t) => Boolean(t.isError));

  if (/GOAL MODE/i.test(text)) {
    return {
      text: "Goal turn complete. I inspected the workspace and made the smallest change consistent with the contract. The independent evaluator decides whether the end state is now verifiable.",
      usage: { inputTokens: 800, outputTokens: 80 },
    };
  }
  if (/independent adversarial verifier/i.test(text)) {
    const hasRecordedFailure = /Recorded failing check:/i.test(text) || failedTools.length > 0;
    const hasEmptyDiff = /Diff:\s*\n?\s*\(empty\)/i.test(text);
    const isReadOnlySurvey = /survey|reconnaissance|read-only|research|audit/i.test(text);
    if (/return a single JSON object with verdict pass, findings, or inconclusive/i.test(text)) {
      if (hasRecordedFailure) {
        return {
          text: JSON.stringify({
            verdict: "findings",
            findings: [{ severity: "major", title: "Recorded checks or tool steps failed", detail: "Offline mock verifier observed failed checks or tool errors." }],
          }),
          usage: { inputTokens: 900, outputTokens: 45 },
        };
      }
      if (hasEmptyDiff && !isReadOnlySurvey) {
        return {
          text: JSON.stringify({
            verdict: "inconclusive",
            findings: [{ severity: "minor", title: "No diff supplied in offline demo", detail: "Connect a real provider in Settings -> Providers to verify live changes." }],
          }),
          usage: { inputTokens: 900, outputTokens: 45 },
        };
      }
      return { text: JSON.stringify({ verdict: "pass", findings: [] }), usage: { inputTokens: 900, outputTokens: 30 } };
    }
    if (hasRecordedFailure) {
      return {
        text: "VERDICT: FAIL\n\nRecorded project checks or tool executions failed, so verification cannot pass in offline demo mode.",
        usage: { inputTokens: 900, outputTokens: 70 },
      };
    }
    if (hasEmptyDiff && !isReadOnlySurvey) {
      return {
        text: "VERDICT: FAIL\n\nDiff is empty (`Diff: (empty)`), so offline demo mode cannot verify unrecorded changes. Run actual changes or connect a real AI provider in Settings -> Providers.",
        usage: { inputTokens: 900, outputTokens: 80 },
      };
    }
    return {
      text: "VERDICT: PASS\n\nScoped verification completed with no recorded failing checks.",
      usage: { inputTokens: 900, outputTokens: 70 },
    };
  }
  if (/read-only reconnaissance|map the directory|survey the repository|probe module/i.test(text)) {
    return { text: "Reconnaissance report: entry points and modules mapped; conventions noted; no writes performed.", usage: { inputTokens: 700, outputTokens: 60 } };
  }

  const configuredPort = Number(process.env.CHORUX_DEMO_PORT);
  const demoPort = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535 ? configuredPort : 4173;
  const ru = /[а-яё]/i.test(text);
  const wantsDashboardDemo = /dashboard|дашборд|лендинг|website|сайт/i.test(text);
  if (wantsDashboardDemo && !turnToolResults.length) {
    return {
      text: ru ? "Создам демодашборд и проверю, что превью загружается." : "I’ll build the sample dashboard and check the local preview.",
      toolCalls: [
        {
          name: "Write",
          input: {
            file_path: "dashboard/index.html",
            content: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chorux Dashboard</title><link rel="stylesheet" href="styles.css"></head><body><main class="shell"><header><h1>Revenue pulse</h1><span class="live">● live</span></header><section class="grid"><article class="card"><p class="label">MRR</p><p class="value" id="mrr">$48,120</p><p class="delta">+12.4% vs last month</p></article><article class="card"><p class="label">Active users</p><p class="value" id="users">8,942</p><p class="delta">+3.1% this week</p></article><article class="card wide"><canvas id="chart" width="720" height="220"></canvas></article></section><button id="refresh">Refresh</button></main><script src="app.js"></script></body></html>`,
          },
        },
        {
          name: "Write",
          input: {
            file_path: "dashboard/styles.css",
            content: `:root{color-scheme:dark;--bg:#0b0d12;--panel:#141821;--line:#242a36;--ink:#eef2f8;--muted:#8b94a7;--accent:#7c5cff}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(1200px 600px at 20% -10%,#1a1640,var(--bg));color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui}.shell{max-width:980px;margin:0 auto;padding:clamp(20px,5vw,48px) clamp(14px,4vw,24px)}header{display:flex;align-items:center;justify-content:space-between}h1{font-size:clamp(23px,6vw,32px);letter-spacing:-.03em;margin:0 0 24px}.live{color:#54e6a5;font-size:13px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}.card{min-width:0;background:linear-gradient(180deg,#171c27,#12161f);border:1px solid var(--line);border-radius:18px;padding:clamp(12px,3vw,20px)}canvas{display:block;width:100%;height:auto}.card.wide{grid-column:span 2}.label{color:var(--muted);margin:0;font-size:12px;text-transform:uppercase;letter-spacing:.12em}.value{font-size:clamp(22px,5vw,34px);margin:8px 0 4px;font-variant-numeric:tabular-nums}.delta{color:#54e6a5;margin:0;font-size:13px}button{margin-top:20px;background:var(--accent);color:white;border:0;border-radius:10px;padding:10px 18px;font-weight:600;cursor:pointer}@media(max-width:375px){.grid{grid-template-columns:1fr}.card.wide{grid-column:span 1}}`,
          },
        },
        {
          name: "Write",
          input: {
            file_path: "dashboard/app.js",
            content: `const canvas=document.getElementById('chart');const ctx=canvas.getContext('2d');const data=Array.from({length:24},(_,i)=>42+Math.sin(i/2.2)*16+Math.random()*10);function draw(){const w=canvas.width,h=canvas.height;ctx.clearRect(0,0,w,h);ctx.strokeStyle='#7c5cff';ctx.lineWidth=3;ctx.beginPath();data.forEach((v,i)=>{const x=(i/(data.length-1))*w;const y=h-(v/90)*h;if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y)});ctx.stroke()}draw();document.getElementById('refresh').addEventListener('click',()=>{data.push(data.shift());draw()});console.log('dashboard ready');`,
          },
        },
        {
          name: "Write",
          input: {
            file_path: "dashboard/verify-preview.mjs",
            content: `import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

test("the preview serves the generated dashboard and its assets", async () => {
  for (const file of ["index.html", "styles.css", "app.js"]) {
    const expected = await readFile(new URL(file, import.meta.url), "utf8");
    const url = "http://127.0.0.1:${demoPort}/" + (file === "index.html" ? "" : file);
    let response;
    const deadline = Date.now() + 8000;
    for (;;) {
      try {
        response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2000) });
        break;
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED" || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    assert.equal(response.status, 200);
    assert.ok(expected.length && await response.text() === expected, file);
  }
});
`,
          },
        },
      ],
      usage: { inputTokens: 3200, outputTokens: 900 },
    };
  }

  if (wantsDashboardDemo && turnToolResults.length > 0 && !turnToolResults.some((t) => t.name === "Bash")) {
    const wroteFiles = succeededTools.some((t) => t.name === "Write");
    if (wroteFiles && !failedTools.length && succeededTools.filter(t => t.name === "Write").length === 4) {
      return {
        text: ru ? "Открываю локальное превью." : "Opening the local preview.",
        toolCalls: [{ name: "Bash", input: { command: `python3 -u -m http.server ${demoPort} --bind 127.0.0.1 --directory dashboard`, description: "Serve dashboard", run_in_background: true } }],
      };
    }
    const reason = failedTools.map((t) => `${t.name}: ${t.content.slice(0, 120)}`).join("; ");
    return {
      text: `Offline demo could not write the sample files${reason ? ` (${reason})` : ""}. No preview server was started.`,
      usage: { inputTokens: 900, outputTokens: 80 },
    };
  }

  if (wantsDashboardDemo && turnToolResults.length > 0) {
    const commands = succeededTools.filter(t => t.name === "Bash");
    if (!failedTools.length && commands.length === 1) {
      return {
        text: ru ? "Сверяю страницу, стили и скрипт с файлами проекта." : "Checking the served page, styles and script against the project files.",
        toolCalls: [{ name: "Bash", input: { command: "node --test dashboard/verify-preview.mjs", description: "Check local dashboard preview" } }],
      };
    }
    const passed = !failedTools.length && commands.length === 2 && succeededTools.filter(t => t.name === "Write").length === 4;
    return {
      text: passed
        ? ru ? "**Дашборд готов.** Открой Canvas, чтобы посмотреть график и карточки выручки.\n\nПроверил, что локальный сервер отдаёт актуальные HTML, CSS и JavaScript. Кнопку обновления и мобильную версию не проверял."
          : "**Dashboard ready.** Open Canvas to see the revenue chart and metrics.\n\nThe preview serves the current HTML, CSS and JavaScript. The refresh button and mobile layout haven’t been tested."
        : ru ? "Не удалось подтвердить загрузку демодашборда. Подробности в журнале команд." : "Could not verify the dashboard preview. See the command output for details.",
      usage: { inputTokens: 1200, outputTokens: 120 },
    };
  }

  if (turnToolResults.length > 0) {
    return {
      text: `Offline demo ran ${succeededTools.length} tool step(s)${failedTools.length ? ` (${failedTools.length} failed: ${failedTools.map((t) => t.name).join(", ")})` : ""}. Connect a real AI model in Settings → Providers for full reasoning.`,
      usage: { inputTokens: 900, outputTokens: 90 },
    };
  }

  return {
    text: [
      "**Offline demo (`mock-chorux-1`)** — no live AI model provider is connected yet, so general prompts and questions are not answered with a real model.",
      "",
      "Available offline right now: `/help`, `/chat`, `/clear`, local shell commands (`! <cmd>`), or the built-in static demo.",
      "",
      "To enable real answers and coding assistance, open **Settings → Providers** and connect OpenAI, Anthropic, Gemini, DeepSeek, ChatGPT Plus/Pro, OpenCode, or Ollama.",
    ].join("\n"),
    usage: { inputTokens: Math.max(120, Math.ceil(text.length / 4)), outputTokens: 95 },
  };
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

export interface ProviderConfig {
  provider: "anthropic" | "openai" | "gemini" | "mock";
  model: string;
  apiKey?: string;
  baseUrl?: string;
  promptCacheKey?: string;
  maxTokens?: number;
  /** OpenAI-compatible endpoints default to Chat Completions when omitted. */
  apiMode?: OpenAIApiMode;
  wireOverride?: WireOverride;
  profile?: ModelProfile;
}

export function providerConfigFromEnv(env: Record<string, string | undefined> = process.env, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  const explicit = overrides.provider ?? env.CHORUX_PROVIDER;
  const anthropicKey = overrides.apiKey ?? env.ANTHROPIC_API_KEY;
  const openaiKey = env.OPENAI_API_KEY ?? env.DEEPSEEK_API_KEY ?? env.OPENROUTER_API_KEY;
  if (explicit === "mock" || env.CHORUX_MOCK === "1") {
    return { provider: "mock", model: overrides.model ?? "mock-chorux-1", ...overrides };
  }
  if (explicit === "anthropic" || (!explicit && anthropicKey)) {
    return {
      provider: "anthropic",
      model: overrides.model ?? env.CHORUX_MODEL ?? "claude-sonnet-4-5",
      apiKey: anthropicKey,
      baseUrl: overrides.baseUrl ?? env.ANTHROPIC_BASE_URL,
      maxTokens: overrides.maxTokens,
    };
  }
  if (explicit === "gemini" || explicit === "google-native") {
    return {
      provider: "gemini", model: overrides.model ?? env.CHORUX_MODEL ?? "gemini-3.6-flash",
      apiKey: overrides.apiKey ?? env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? env.GOOGLE_GENERATIVE_AI_API_KEY,
      baseUrl: overrides.baseUrl ?? GEMINI_API_BASE, maxTokens: overrides.maxTokens,
    };
  }
  if (explicit === "openai" || (!explicit && openaiKey)) {
    const isDeepSeek = Boolean(env.DEEPSEEK_API_KEY) && !env.OPENAI_API_KEY;
    return {
      provider: "openai",
      model: overrides.model ?? env.CHORUX_MODEL ?? (isDeepSeek ? "deepseek-chat" : "gpt-5.1"),
      apiKey: overrides.apiKey ?? openaiKey,
      baseUrl: overrides.baseUrl ?? env.OPENAI_BASE_URL ?? (isDeepSeek ? "https://api.deepseek.com/v1" : undefined),
      promptCacheKey: overrides.promptCacheKey ?? env.CHORUX_CACHE_KEY,
      maxTokens: overrides.maxTokens,
      apiMode: overrides.apiMode ?? ((env.CHORUX_OPENAI_API_MODE ?? env.OPENAI_API_MODE) === "responses" ? "responses" : "chat_completions"),
    };
  }
  return { provider: "mock", model: overrides.model ?? "mock-chorux-1", ...overrides };
}

export function createProvider(cfg: ProviderConfig): LlmProvider {
  if (cfg.provider === "gemini") {
    if (!cfg.apiKey) throw new Error("GEMINI_API_KEY is required");
    const baseUrl = cfg.baseUrl ?? GEMINI_API_BASE;
    return new GeminiProvider({
      model: cfg.model, apiKey: cfg.apiKey, baseUrl, maxTokens: cfg.maxTokens,
      profile: cfg.profile ?? modelProfile({ protocol: "gemini", model: cfg.model, baseUrl, accountScope: geminiAccountScope(cfg.apiKey) }),
    });
  }
  if (cfg.provider === "anthropic") {
    if (!cfg.apiKey) throw new Error("ANTHROPIC_API_KEY is required");
    return new AnthropicProvider({ apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl, maxTokens: cfg.maxTokens, profile: cfg.profile });
  }
  if (cfg.provider === "openai") {
    if (!cfg.apiKey) throw new Error("OPENAI_API_KEY or DEEPSEEK_API_KEY is required");
    return new OpenAICompatProvider({
      apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl,
      maxTokens: cfg.maxTokens, promptCacheKey: cfg.promptCacheKey, apiMode: cfg.apiMode,
      profile: cfg.profile ?? modelProfile({ protocol: "openai", model: cfg.model, baseUrl: cfg.baseUrl, apiMode: cfg.apiMode, wireOverride: cfg.wireOverride }),
    });
  }
  return new MockProvider(cfg.model);
}

export * from "./presets";

export * from "./context";

/* ------------------------------------------------------------------ */
/* Provider-priced cost accounting (USD per 1M tokens)                 */
/* ------------------------------------------------------------------ */

interface ModelPrice { in: number; out: number; cachedIn?: number }
const PRICES: Array<[RegExp, ModelPrice]> = [
  [/deepseek-v4\.1-flash|deepseek-v4-flash/i, { in: 0.28, out: 0.42, cachedIn: 0.028 }],
  [/deepseek-v4-pro/i, { in: 0.84, out: 1.26, cachedIn: 0.084 }],
  [/deepseek-reasoner|deepseek-r1/i, { in: 0.55, out: 2.19, cachedIn: 0.14 }],
  [/deepseek-chat|deepseek-v3/i, { in: 0.27, out: 1.1, cachedIn: 0.07 }],
  [/kimi-k2|moonshot-v1/i, { in: 0.6, out: 2.5, cachedIn: 0.15 }],
  [/glm-5\.3-flash|glm-5\.3/i, { in: 0.14, out: 0.44, cachedIn: 0.014 }],
  [/glm-5\.1/i, { in: 0.6, out: 2.2, cachedIn: 0.06 }],
  [/glm-4/i, { in: 0.5, out: 2.0, cachedIn: 0.1 }],
  [/claude-sonnet-5|claude-(?:sonnet-)?4(?:-5|-6)?|claude-3-7-sonnet|claude-3-5-sonnet/i, { in: 3, out: 15, cachedIn: 0.3 }],
  [/claude-haiku-4-5|claude-(?:3-5-)?haiku/i, { in: 1, out: 5, cachedIn: 0.1 }],
  [/claude-opus-4-[56]|claude-opus-4\.5/i, { in: 5, out: 25, cachedIn: 0.5 }],
  [/claude-opus-4/i, { in: 15, out: 75, cachedIn: 1.5 }],
  [/gpt-5-codex/i, { in: 1.25, out: 10, cachedIn: 0.125 }],
  [/gpt-5\.1|gpt-5-mini/i, { in: 0.25, out: 2, cachedIn: 0.025 }],
  [/gpt-5-nano/i, { in: 0.05, out: 0.4, cachedIn: 0.005 }],
  [/gpt-5/i, { in: 1.25, out: 10, cachedIn: 0.125 }],
  [/gpt-4\.1-nano/i, { in: 0.1, out: 0.4, cachedIn: 0.025 }],
  [/gpt-4\.1-mini/i, { in: 0.4, out: 1.6, cachedIn: 0.1 }],
  [/gpt-4\.1/i, { in: 2, out: 8, cachedIn: 0.5 }],
  [/gpt-4o-mini/i, { in: 0.15, out: 0.6, cachedIn: 0.075 }],
  [/gpt-4o/i, { in: 2.5, out: 10, cachedIn: 1.25 }],
  [/o4-mini|o3-mini/i, { in: 1.1, out: 4.4, cachedIn: 0.275 }],
  [/\bo3\b|\bo1\b/i, { in: 2, out: 8, cachedIn: 0.5 }],
  [/gemini-2\.5-flash|gemini-3(?:\.\d+)?-flash/i, { in: 0.3, out: 2.5, cachedIn: 0.075 }],
  [/gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro/i, { in: 1.25, out: 10, cachedIn: 0.31 }],
  [/qwen3|qwen-plus|qwen-coder/i, { in: 0.4, out: 1.2, cachedIn: 0.1 }],
  [/qwen-max/i, { in: 1.6, out: 6.4, cachedIn: 0.4 }],
];

/** Estimated cost based on the embedded pricing table. */
export function estimateModelCost(model: string, tokensIn: number, tokensOut: number, cachedTokens = 0): number | undefined {
  const price = PRICES.find(([re]) => re.test(model))?.[1];
  if (!price) return undefined;
  const inBilled = Math.max(0, tokensIn - cachedTokens);
  return (inBilled / 1e6) * price.in
    + (cachedTokens / 1e6) * (price.cachedIn ?? price.in)
    + (tokensOut / 1e6) * price.out;
}

export function costForModel(model: string, tokensIn: number, tokensOut: number, cachedTokens = 0): number {
  return estimateModelCost(model, tokensIn, tokensOut, cachedTokens) ?? 0;
}

export * from "./chatgpt-models";

export * from "./model-profile";
export * from "./provider-error";
export { lastSystemWakeAt, notifySystemWake, onSystemWake } from "@chorux/core";
