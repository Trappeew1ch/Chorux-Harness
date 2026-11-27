import type { ProviderFailureCode, RuntimeFailure, ToolFailureCode } from "@chorux/core";

const providerLabels: Record<ProviderFailureCode, string> = {
  timeout: "Model request timed out", rate_limit: "Provider rate limit", authorization: "Connection needs attention",
  authorization_expired: "Sign-in expired", unavailable: "Provider unavailable", connection_refused: "Could not connect to provider",
  invalid_request: "Provider rejected the request",
  invalid_response: "Invalid model response", partial_response: "Incomplete model response", unconfigured: "Connection unavailable",
  rejected: "Response declined by provider", policy_blocked: "Blocked by project rules", budget_exhausted: "Token limit reached", cancelled: "Stopped", unknown: "Provider error",
};

const toolLabels: Record<ToolFailureCode, string> = {
  invalid_input: "Invalid input", tool_missing: "Tool unavailable", policy_blocked: "Blocked by permissions",
  declined: "Approval declined", repeat_blocked: "Repeated call blocked", timeout: "Tool timed out",
  cancelled: "Stopped", execution_failed: "Tool failed", unknown_outcome: "Outcome unknown",
};

export function failureLabel(failure: RuntimeFailure): string {
  return failure.origin === "provider" ? providerLabels[failure.code] : toolLabels[failure.code];
}
