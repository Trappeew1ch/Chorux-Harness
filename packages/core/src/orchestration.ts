export type DirectorLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface DirectorLimits {
  edits: number;
  files: number;
  lines: number;
  scope: "workspace" | "tests" | "docs";
}
export interface Orchestration {
  cli: "codex" | "claude" | "agy" | "chorux";
  connectionId?: string;
  model: string;
  level?: DirectorLevel;
  access: "advisor" | "small" | "pair" | "custom";
  limits?: DirectorLimits;
  instructions?: string;
}
export interface DirectorModel {
  cli: Orchestration["cli"];
  connectionId?: string;
  model: string;
  label: string;
  source: string;
  levels: DirectorLevel[];
  variants?: Partial<Record<DirectorLevel, string>>;
}

export const directorPresets = {
  advisor: { edits: 0, files: 0, lines: 0, scope: "workspace" },
  small: { edits: 1, files: 1, lines: 20, scope: "workspace" },
  pair: { edits: 3, files: 3, lines: 200, scope: "workspace" },
} as const;
export function directorLimits(config: Orchestration): DirectorLimits {
  return config.access === "custom" ? config.limits ?? directorPresets.advisor : directorPresets[config.access];
}
