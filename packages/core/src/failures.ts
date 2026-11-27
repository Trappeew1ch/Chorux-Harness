export type ProviderFailureCode =
  | "cancelled" | "timeout" | "rate_limit" | "authorization" | "authorization_expired"
  | "unavailable" | "connection_refused" | "invalid_request" | "invalid_response" | "partial_response"
  | "unconfigured" | "rejected" | "policy_blocked" | "budget_exhausted" | "unknown";

export type ToolFailureCode =
  | "invalid_input" | "tool_missing" | "policy_blocked" | "declined" | "repeat_blocked"
  | "timeout" | "cancelled" | "execution_failed" | "unknown_outcome";

export type FailureRecovery = "retry" | "connection" | "change_request" | "review_permissions" | "inspect_outcome" | "none";

export type RuntimeFailure =
  | { origin: "provider"; code: ProviderFailureCode; recovery: FailureRecovery; status?: number; connectionId?: string }
  | { origin: "tool"; code: ToolFailureCode; recovery: FailureRecovery };

export function toolFailure(code: ToolFailureCode) {
  const recovery: FailureRecovery = code === "unknown_outcome" ? "inspect_outcome"
    : code === "policy_blocked" || code === "declined" ? "review_permissions"
    : code === "execution_failed" || code === "cancelled" || code === "timeout" ? "none"
    : "change_request";
  return { origin: "tool" as const, code, recovery };
}
