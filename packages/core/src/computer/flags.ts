import { z } from "zod";

export const ComputerFeatureFlagsSchema = z.object({
  workMode: z.boolean().default(false),
  verifiedBatch: z.boolean().default(false),
  nativeAX: z.boolean().default(false),
  skillReplay: z.boolean().default(false),
  localVision: z.boolean().default(false),
}).strict();

export type ComputerFeatureFlags = z.infer<typeof ComputerFeatureFlagsSchema>;
export type ComputerFeatureFlagName = keyof ComputerFeatureFlags;

export const DEFAULT_COMPUTER_FLAGS: ComputerFeatureFlags = Object.freeze({
  workMode: false,
  verifiedBatch: false,
  nativeAX: false,
  skillReplay: false,
  localVision: false,
});

export const ComputerFeatureFlagPatchSchema = z.object({
  workMode: z.boolean().optional(),
  verifiedBatch: z.boolean().optional(),
  nativeAX: z.boolean().optional(),
  skillReplay: z.boolean().optional(),
  localVision: z.boolean().optional(),
}).strict();

export type ComputerFeatureFlagPatch = z.infer<typeof ComputerFeatureFlagPatchSchema>;

/**
 * Controls computer-use capability flags and graceful disable semantics:
 * when a flag is turned off, new invocations are refused immediately while
 * already-dispatched in-flight effects can finish verification and results/journal remain readable.
 */
export class FeatureFlagController {
  private flags: ComputerFeatureFlags;
  private readonly inFlightEffects = new Map<string, ComputerFeatureFlagName>();

  constructor(initial?: Partial<ComputerFeatureFlags> | null) {
    this.flags = ComputerFeatureFlagsSchema.parse({
      ...DEFAULT_COMPUTER_FLAGS,
      ...(initial ?? {}),
    });
  }

  snapshot(): ComputerFeatureFlags {
    return { ...this.flags };
  }

  isEnabled(flag: ComputerFeatureFlagName): boolean {
    return this.flags[flag];
  }

  canStart(flag: ComputerFeatureFlagName): boolean {
    return this.flags[flag];
  }

  beginEffect(operationId: string, flag: ComputerFeatureFlagName): boolean {
    if (!this.flags[flag]) return false;
    this.inFlightEffects.set(operationId, flag);
    return true;
  }

  canVerifyInFlight(operationId: string): boolean {
    return this.inFlightEffects.has(operationId);
  }

  endEffect(operationId: string): void {
    this.inFlightEffects.delete(operationId);
  }

  inFlightCount(): number {
    return this.inFlightEffects.size;
  }

  update(patch: ComputerFeatureFlagPatch): ComputerFeatureFlags {
    const parsed = ComputerFeatureFlagPatchSchema.parse(patch);
    this.flags = { ...this.flags, ...parsed };
    return this.snapshot();
  }
}
