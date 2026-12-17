import { z } from "zod";
import {
  ComputerFeatureFlagPatchSchema,
  ComputerFeatureFlagsSchema,
  DEFAULT_COMPUTER_FLAGS,
} from "./flags";

export const DEFAULT_COMPUTER_EXCLUDED_APPS: readonly string[] = Object.freeze([
  "1Password",
  "Bitwarden",
  "KeePassXC",
  "Keychain Access",
  "Passwords",
  "Terminal",
  "iTerm2",
  "Warp",
  "Ghostty",
  "SecurityAgent",
  "loginwindow",
]);

export const ComputerInputModeSchema = z.enum(["dry-run", "background", "drive", "guide"]);
export type ComputerInputMode = z.infer<typeof ComputerInputModeSchema>;

export const DecisionModelBackendSchema = z.enum(["local", "provider", "off"]);
export type DecisionModelBackend = z.infer<typeof DecisionModelBackendSchema>;

export const DecisionModelConfigSchema = z.object({
  backend: DecisionModelBackendSchema,
  providerId: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(200).optional(),
  riskThreshold: z.number().min(0).max(1),
  timeoutMs: z.number().int().min(200).max(30_000),
}).strict();
export type DecisionModelConfig = z.infer<typeof DecisionModelConfigSchema>;

export const ComputerUseConfigSchema = z.object({
  flags: ComputerFeatureFlagsSchema,
  inputMode: ComputerInputModeSchema,
  allowDrive: z.boolean(),
  confirmations: z.boolean(),
  instantCommands: z.boolean(),
  escKillSwitch: z.boolean(),
  decisionModel: DecisionModelConfigSchema,
  excludedApps: z.array(z.string().min(1).max(120)).max(100),
}).strict();
export type ComputerUseConfig = z.infer<typeof ComputerUseConfigSchema>;

export const DecisionModelConfigPatchSchema = z.object({
  backend: DecisionModelBackendSchema.optional(),
  providerId: z.string().max(120).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  riskThreshold: z.number().min(0).max(1).optional(),
  timeoutMs: z.number().int().min(200).max(30_000).optional(),
}).strict();
export type DecisionModelConfigPatch = z.infer<typeof DecisionModelConfigPatchSchema>;

export const ComputerUseConfigPatchSchema = z.object({
  flags: ComputerFeatureFlagPatchSchema.optional(),
  inputMode: ComputerInputModeSchema.optional(),
  allowDrive: z.boolean().optional(),
  confirmations: z.boolean().optional(),
  instantCommands: z.boolean().optional(),
  escKillSwitch: z.boolean().optional(),
  decisionModel: DecisionModelConfigPatchSchema.optional(),
  excludedApps: z.array(z.string().min(1).max(120)).max(100).optional(),
}).strict();
export type ComputerUseConfigPatch = z.infer<typeof ComputerUseConfigPatchSchema>;

export const DEFAULT_COMPUTER_USE_CONFIG: ComputerUseConfig = {
  flags: { ...DEFAULT_COMPUTER_FLAGS },
  inputMode: "background",
  allowDrive: false,
  confirmations: true,
  instantCommands: true,
  escKillSwitch: true,
  decisionModel: {
    backend: "local",
    riskThreshold: 0.6,
    timeoutMs: 2500,
  },
  excludedApps: [...DEFAULT_COMPUTER_EXCLUDED_APPS],
};

function sanitizeExcludedApps(raw: readonly string[] | undefined): string[] {
  if (!raw) return [...DEFAULT_COMPUTER_EXCLUDED_APPS];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.slice(0, 120));
    if (out.length >= 100) break;
  }
  return out;
}

function normalizeOptionalId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Safely normalizes stored KV data (partial or legacy) into a complete, schema-valid ComputerUseConfig.
 */
export function normalizeComputerUseConfig(raw: unknown): ComputerUseConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawFlags = obj.flags && typeof obj.flags === "object" ? obj.flags : {};
  const flagsParsed = ComputerFeatureFlagsSchema.safeParse({
    ...DEFAULT_COMPUTER_FLAGS,
    ...(rawFlags as Record<string, unknown>),
  });
  const flags = flagsParsed.success ? flagsParsed.data : { ...DEFAULT_COMPUTER_FLAGS };

  const allowDrive = typeof obj.allowDrive === "boolean" ? obj.allowDrive : DEFAULT_COMPUTER_USE_CONFIG.allowDrive;
  const rawMode = ComputerInputModeSchema.safeParse(obj.inputMode);
  let inputMode: ComputerInputMode = rawMode.success ? rawMode.data : DEFAULT_COMPUTER_USE_CONFIG.inputMode;
  if (inputMode === "drive" && !allowDrive) {
    inputMode = "background";
  }

  const rawDecision = obj.decisionModel && typeof obj.decisionModel === "object"
    ? (obj.decisionModel as Record<string, unknown>)
    : {};
  const decisionCandidate = {
    backend: DecisionModelBackendSchema.safeParse(rawDecision.backend).success
      ? rawDecision.backend
      : DEFAULT_COMPUTER_USE_CONFIG.decisionModel.backend,
    providerId: normalizeOptionalId(rawDecision.providerId as string | undefined),
    model: normalizeOptionalId(rawDecision.model as string | undefined),
    riskThreshold: typeof rawDecision.riskThreshold === "number" && Number.isFinite(rawDecision.riskThreshold)
      ? Math.min(1, Math.max(0, rawDecision.riskThreshold))
      : DEFAULT_COMPUTER_USE_CONFIG.decisionModel.riskThreshold,
    timeoutMs: typeof rawDecision.timeoutMs === "number" && Number.isFinite(rawDecision.timeoutMs)
      ? Math.min(30_000, Math.max(200, Math.round(rawDecision.timeoutMs)))
      : DEFAULT_COMPUTER_USE_CONFIG.decisionModel.timeoutMs,
  };
  const decisionModel = DecisionModelConfigSchema.parse(decisionCandidate);

  const excludedApps = Array.isArray(obj.excludedApps)
    ? sanitizeExcludedApps(obj.excludedApps.filter((v): v is string => typeof v === "string"))
    : [...DEFAULT_COMPUTER_EXCLUDED_APPS];

  return ComputerUseConfigSchema.parse({
    flags,
    inputMode,
    allowDrive,
    confirmations: typeof obj.confirmations === "boolean" ? obj.confirmations : DEFAULT_COMPUTER_USE_CONFIG.confirmations,
    instantCommands: typeof obj.instantCommands === "boolean" ? obj.instantCommands : DEFAULT_COMPUTER_USE_CONFIG.instantCommands,
    escKillSwitch: typeof obj.escKillSwitch === "boolean" ? obj.escKillSwitch : DEFAULT_COMPUTER_USE_CONFIG.escKillSwitch,
    decisionModel,
    excludedApps,
  });
}

/**
 * Merges a validated config patch into base config while enforcing drive opt-in invariants.
 */
export function mergeComputerUseConfig(base: ComputerUseConfig, patch: ComputerUseConfigPatch): ComputerUseConfig {
  const parsedPatch = ComputerUseConfigPatchSchema.parse(patch);
  const allowDrive = parsedPatch.allowDrive ?? base.allowDrive;
  let inputMode = parsedPatch.inputMode ?? base.inputMode;
  if (inputMode === "drive" && !allowDrive) {
    inputMode = "background";
  }

  const nextDecision: DecisionModelConfig = {
    backend: parsedPatch.decisionModel?.backend ?? base.decisionModel.backend,
    providerId: parsedPatch.decisionModel && "providerId" in parsedPatch.decisionModel
      ? normalizeOptionalId(parsedPatch.decisionModel.providerId)
      : base.decisionModel.providerId,
    model: parsedPatch.decisionModel && "model" in parsedPatch.decisionModel
      ? normalizeOptionalId(parsedPatch.decisionModel.model)
      : base.decisionModel.model,
    riskThreshold: parsedPatch.decisionModel?.riskThreshold ?? base.decisionModel.riskThreshold,
    timeoutMs: parsedPatch.decisionModel?.timeoutMs ?? base.decisionModel.timeoutMs,
  };

  return ComputerUseConfigSchema.parse({
    flags: {
      ...base.flags,
      ...(parsedPatch.flags ?? {}),
    },
    inputMode,
    allowDrive,
    confirmations: parsedPatch.confirmations ?? base.confirmations,
    instantCommands: parsedPatch.instantCommands ?? base.instantCommands,
    escKillSwitch: parsedPatch.escKillSwitch ?? base.escKillSwitch,
    decisionModel: nextDecision,
    excludedApps: parsedPatch.excludedApps !== undefined
      ? sanitizeExcludedApps(parsedPatch.excludedApps)
      : [...base.excludedApps],
  });
}
