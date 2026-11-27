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
  overloaded_error: "unavailable", server_error: "unavailable", api_error: "unavailable",
  authentication_error: "authorization", invalid_api_key: "authorization",
  token_expired: "authorization_expired", permission_error: "authorization",
  invalid_request_error: "invalid_request", context_length_exceeded: "invalid_request",
  content_filter: "rejected", content_policy_violation: "rejected",
};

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

export function normalizeProviderFailure(error: unknown, signal?: AbortSignal): ProviderFailure {
  if (error instanceof ProviderFailure) return error;
  const name = error instanceof Error ? error.name : undefined;
  const signalReason = signal?.aborted ? signal.reason : undefined;
  if (signalReason?.name === "TimeoutError" || name === "TimeoutError") {
    return new ProviderFailure("timeout", "The model request timed out.");
  }
  if (signal?.aborted || name === "AbortError") return new ProviderFailure("cancelled", "The model request was cancelled.");
  const failure = error as { code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  if (failure?.code === "ECONNREFUSED" || failure?.cause?.code === "ECONNREFUSED"
    || /\bECONNREFUSED\b/.test(`${failure?.message ?? ""} ${failure?.cause?.message ?? ""}`)) {
    return new ProviderFailure("connection_refused", "Could not connect to the model. Check the provider endpoint or local proxy, then try again.");
  }
  return new ProviderFailure("unknown", error instanceof Error ? error.message : String(error));
}

export function mayRetryOnAnotherConnection(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return error instanceof ProviderFailure
    && (error.code === "rate_limit" || error.code === "unavailable" || error.code === "timeout" || error.code === "connection_refused");
}
