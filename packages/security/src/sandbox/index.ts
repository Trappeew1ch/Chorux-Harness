import { BubblewrapAdapter } from "./bubblewrap";
import { SeatbeltAdapter } from "./seatbelt";
import type { SandboxAdapter, SandboxAdapterOptions, SandboxPreparation } from "./types";

class UnsupportedSandboxAdapter implements SandboxAdapter {
  readonly backend = "unsupported" as const;

  constructor(public readonly platform: NodeJS.Platform) {}

  prepare(): SandboxPreparation {
    return {
      supported: false,
      backend: "unsupported",
      platform: this.platform,
      code: "unsupported-platform",
      reason: `No OS command sandbox is available for ${this.platform}; execution must be denied or run unsandboxed only after explicit approval.`,
    };
  }
}

export function createSandboxAdapter(options: SandboxAdapterOptions = {}): SandboxAdapter {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") return new SeatbeltAdapter(options);
  if (platform === "linux") return new BubblewrapAdapter(options);
  return new UnsupportedSandboxAdapter(platform);
}
