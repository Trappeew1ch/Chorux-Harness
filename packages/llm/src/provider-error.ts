import { redact, type FailureRecovery, type ProviderFailureCode, type RuntimeFailure } from "@chorux/core";
export type { ProviderFailureCode } from "@chorux/core";

export class ProviderFailure extends Error {
  constructor(readonly code: ProviderFailureCode, message: string, readonly status?: number) {
    super(message);
    this.name = "ProviderFailure";
  }

  details(connectionId?: string): RuntimeFailure {
    const recovery: FailureRecovery = this.code === "authorization" || this.code === "authorization_expired" || this.code === "unconfigured"
      ? "connection"
      : this.code === "rate_limit" || this.code === "unavailable" || this.code === "timeout" || this.code === "connection_refused" ? "retry"
      : this.code === "policy_blocked" ? "review_permissions"
      : this.code === "rejected" || this.code === "invalid_request" || this.code === "partial_response" ? "change_request"
      : "none";
    return { origin: "provider", code: this.code, recovery,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(connectionId ? { connectionId } : {}),
    };
  }
}

export class MalformedToolArguments extends ProviderFailure {
  constructor(message = "The provider returned malformed tool arguments.") { super("invalid_response", message); }
}

const MAX_ERROR_BODY_BYTES = 16_384;

function sanitizeProviderText(raw: string, maxLen = 400): string {
  const cleaned = redact(raw)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, "$1[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function formatErrorObject(obj: Record<string, unknown>): string | undefined {
  const nested = Array.isArray(obj.error) ? obj.error[0] : obj.error;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const inner = formatErrorObject(nested as Record<string, unknown>);
    if (inner) return inner;
  }
  const message = typeof obj.message === "string" ? obj.message.trim()
    : typeof obj.detail === "string" ? obj.detail.trim()
    : typeof obj.error === "string" ? obj.error.trim()
    : undefined;
  const code = typeof obj.code === "string" ? obj.code.trim()
    : typeof obj.status === "string" ? obj.status.trim() : undefined;
  const param = typeof obj.param === "string" ? obj.param.trim() : undefined;
  const meta = [code && (!message || !message.includes(code)) ? code : "", param && (!message || !message.includes(param)) ? `param=${param}` : ""]
    .filter(Boolean)
    .join(", ");
  if (message) return meta ? `${message} (${meta})` : message;
  return meta || undefined;
}

export function extractProviderErrorMessage(payload: unknown): string | undefined {
  if (typeof payload === "string") return sanitizeProviderText(payload) || undefined;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const extracted = extractProviderErrorMessage(item);
      if (extracted) return extracted;
    }
    return undefined;
  }
  if (!payload || typeof payload !== "object") return undefined;
  const raw = formatErrorObject(payload as Record<string, unknown>);
  return raw ? sanitizeProviderText(raw) || undefined : undefined;
}

async function readBoundedText(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value?.byteLength) break;
      const take = Math.min(value.byteLength, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (take < value.byteLength) break;
    }
  } catch {
    // Best-effort read of error body.
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return total ? new TextDecoder().decode(Buffer.concat(chunks, total)) : "";
}

export async function readHttpFailure(provider: string, res: Response): Promise<ProviderFailure> {
  const raw = await readBoundedText(res);
  let detail: string | undefined;
  const trimmed = raw.trim();
  if (trimmed) {
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try { detail = extractProviderErrorMessage(JSON.parse(trimmed)); } catch { /* fall through */ }
    }
    if (!detail && !trimmed.startsWith("<")) {
      detail = sanitizeProviderText(trimmed, 300) || undefined;
    } else if (!detail && trimmed.startsWith("<")) {
      const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
      const stripped = titleMatch?.[1] ?? trimmed.replace(/<[^>]+>/g, " ");
      detail = sanitizeProviderText(stripped, 200) || undefined;
    }
  }
  const message = detail ? `${provider} returned HTTP ${res.status}: ${detail}` : undefined;
  return httpFailure(provider, res.status, message);
}

export function httpFailure(provider: string, status: number, detail?: string): ProviderFailure {
  const code = status === 429 ? "rate_limit" : status === 401 || status === 403 ? "authorization"
    : status === 408 || status === 504 ? "timeout"
    : status >= 500 ? "unavailable" : "invalid_request";
  return new ProviderFailure(code, detail ?? `${provider} returned HTTP ${status}.`, status);
}

const streamCodes: Partial<Record<string, ProviderFailureCode>> = {
  rate_limit_exceeded: "rate_limit", rate_limit_error: "rate_limit",
  overloaded_error: "unavailable", overloaded: "unavailable",
  server_error: "unavailable", api_error: "unavailable",
  service_unavailable: "unavailable", internal_error: "unavailable", bad_gateway: "unavailable",
  timeout: "timeout", timed_out: "timeout", request_timeout: "timeout", gateway_timeout: "timeout",
  authentication_error: "authorization", invalid_api_key: "authorization",
  token_expired: "authorization_expired", permission_error: "authorization",
  invalid_request_error: "invalid_request", context_length_exceeded: "invalid_request",
  content_filter: "rejected", content_policy_violation: "rejected",
};

const CONTEXT_LENGTH_RE =
  /(context[_\s-]?length(?:[_\s-]?exceeded)?|maximum context length|context window(?: exceeds)?|prompt is too long|too many tokens|exceeds? the maximum (?:number of )?tokens|request too large|input is too long|exceeds.*token limit|reduce your prompt|please reduce the length)/i;

export function isContextLengthMessage(message: string): boolean {
  return CONTEXT_LENGTH_RE.test(message);
}

export function isContextLengthFailure(error: unknown): boolean {
  if (!(error instanceof ProviderFailure)) return false;
  if (error.code !== "invalid_request" && error.code !== "unknown") return false;
  if (error.status !== undefined && error.status !== 400 && error.status !== 413) return false;
  return isContextLengthMessage(error.message);
}

export function streamingFailure(detail: unknown, message: string): ProviderFailure {
  const error = detail as { code?: unknown; type?: unknown } | null;
  const key = typeof error?.code === "string" ? error.code : typeof error?.type === "string" ? error.type : "";
  const code = Object.hasOwn(streamCodes, key) ? streamCodes[key] : undefined;
  const extracted = extractProviderErrorMessage(detail);
  const fullMessage = extracted && !message.includes(extracted)
    ? `${message.replace(/\.$/, "")}: ${extracted}`
    : message;
  return new ProviderFailure(code ?? "unknown", fullMessage);
}

const NETWORK_TIMEOUT_CODES = new Set([
  "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ERR_HTTP2_PING_TIMEOUT",
]);

const NETWORK_UNAVAILABLE_CODES = new Set([
  "ECONNRESET", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH",
  "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET", "UND_ERR_CLOSED",
]);

const TRANSIENT_NETWORK_RE =
  /\b(ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_[A-Z_]+|socket hang up|fetch failed|premature close|broken pipe|connection reset|network connection lost|temporarily unavailable|unexpected eof)\b/i;

export function normalizeProviderFailure(error: unknown, signal?: AbortSignal): ProviderFailure {
  if (error instanceof ProviderFailure) return error;
  const name = error instanceof Error ? error.name : undefined;
  const signalReason = signal?.aborted ? signal.reason : undefined;
  if (signalReason?.name === "TimeoutError" || name === "TimeoutError") {
    return new ProviderFailure("timeout", "The model request timed out.");
  }
  if (signal?.aborted || name === "AbortError") return new ProviderFailure("cancelled", "The model request was cancelled.");
  const failure = error as { code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const codes = [failure?.code, failure?.cause?.code].filter((code): code is string => typeof code === "string");
  const combined = `${failure?.message ?? (error instanceof Error ? error.message : String(error))} ${failure?.cause?.message ?? ""}`;
  if (codes.includes("ECONNREFUSED") || /\bECONNREFUSED\b/.test(combined)) {
    return new ProviderFailure("connection_refused", "Could not connect to the model. Check the provider endpoint or local proxy, then try again.");
  }
  if (codes.some((code) => NETWORK_TIMEOUT_CODES.has(code)) || /\bETIMEDOUT\b/.test(combined)) {
    return new ProviderFailure("timeout", "The model connection timed out.");
  }
  if (codes.some((code) => NETWORK_UNAVAILABLE_CODES.has(code)) || TRANSIENT_NETWORK_RE.test(combined)) {
    return new ProviderFailure(
      "unavailable",
      sanitizeProviderText(combined) || "Lost connection to the model provider.",
    );
  }
  return new ProviderFailure("unknown", error instanceof Error ? error.message : String(error));
}

export function isNetworkConnectivityFailure(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ProviderFailure) {
    if (error.code === "unavailable" && /offline|enotfound|eai_again|enetunreach|ehostunreach|econn|socket|fetch failed|lost connection|network/i.test(error.message)) {
      return true;
    }
    if (error.code === "timeout" && /timed out|connection stalled|system sleep|etimedout/i.test(error.message)) {
      return true;
    }
    return false;
  }
  const failure = error as { code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const codes = [failure?.code, failure?.cause?.code].filter((c): c is string => typeof c === "string");
  if (codes.some((c) => NETWORK_TIMEOUT_CODES.has(c) || NETWORK_UNAVAILABLE_CODES.has(c))) return true;
  const msg = `${failure?.message ?? (error instanceof Error ? error.message : String(error))} ${failure?.cause?.message ?? ""}`;
  return TRANSIENT_NETWORK_RE.test(msg);
}

export function mayRetryOnAnotherConnection(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return error instanceof ProviderFailure
    && (error.code === "rate_limit" || error.code === "unavailable" || error.code === "timeout" || error.code === "connection_refused");
}
