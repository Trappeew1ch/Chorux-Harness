const labels: Record<string, string> = {
  waiting_service: "Waiting for model service",
  needs_login: "Sign in required", needs_verification: "Verification required",
  needs_user: "Manual step required", unverified: "Check result before retrying",
  succeeded: "Completed", failed: "Failed", skipped: "Skipped", running: "Working",
};
export function routineStatus(status: string) {
  return labels[status] ?? status;
}
