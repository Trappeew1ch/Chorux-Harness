import type { SkillPackErrorCode } from "./types";

export class SkillPackError extends Error {
  constructor(
    public readonly code: SkillPackErrorCode,
    message: string,
    public readonly details?: string[],
  ) {
    super(message);
    this.name = "SkillPackError";
  }
}

export function fail(code: SkillPackErrorCode, message: string, details?: string[]): never {
  throw new SkillPackError(code, message, details);
}
