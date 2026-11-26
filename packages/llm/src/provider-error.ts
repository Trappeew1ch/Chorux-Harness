import type { FailureRecovery, ProviderFailureCode, RuntimeFailure } from "@chorux/core";
export type { ProviderFailureCode } from "@chorux/core";

export class ProviderFailure extends Error {
  constructor(readonly code: ProviderFailureCode, message: string, readonly status?: number) {
    super(message);
    this.name = "ProviderFailure";
  }

  details(connectionId?: string): RuntimeFailure {
    const recovery: FailureRecovery = this.code === "authorization" || this.code === "authorization_expired" || this.code === "unconfigured"
      ? "connection"
      : this.code === "rate_limit" || this.code === "unavailable" || this.code === "timeout" ? "retry"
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
  return new ProviderFailure(code ?? "unknown", message);
}

export function normalizeProviderFailure(error: unknown, signal?: AbortSignal): ProviderFailure {
  if (error instanceof ProviderFailure) return error;
  const name = error instanceof Error ? error.name : undefined;
  const signalReason = signal?.aborted ? signal.reason : undefined;
  if (signalReason?.name === "TimeoutError" || name === "TimeoutError") {
    return new ProviderFailure("timeout", "The model request timed out.");
  }
  if (signal?.aborted || name === "AbortError") return new ProviderFailure("cancelled", "The model request was cancelled.");
  return new ProviderFailure("unknown", error instanceof Error ? error.message : String(error));
}

export function mayRetryOnAnotherConnection(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  return error instanceof ProviderFailure
    && (error.code === "rate_limit" || error.code === "unavailable" || error.code === "timeout");
}
