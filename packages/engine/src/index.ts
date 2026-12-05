export * from "./engine";
export * from "./compaction";
export * from "./checkpoints";
export * from "./h2a";
export * from "./prompt";
export * from "./suggestions";
export { captureEvidenceBasis, currentCheckEvidence, evidenceNeedsRefresh, isNonCodeArtifact } from "./evidence";
export { verificationTargets } from "./project-profile";
export { findAffectedTests, type AffectedTestsReport } from "./affected-tests";
export * from "./lsp";
export {
  checkFileDiagnostics,
  DiagnosticBaselineTracker,
  lspDiagnosticSignature,
  lineDiagnosticSignature,
  type CheckFileDiagnosticsOptions,
  type DiagnosticResult,
} from "./diagnostics";
export {
  RunHookBlocked,
  loadRunHooks,
  evaluateRunHooks,
  evaluateHooks,
  loadLifecycleHooks,
  saveLifecycleHooks,
  matchesHookPattern,
  runLifecycleHooks,
  type LifecycleHookRunOptions,
  type LifecycleHookRunResult,
} from "./run-hooks";
