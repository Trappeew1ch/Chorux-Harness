export type PluginErrorCode =
  | "INVALID_SOURCE"
  | "INVALID_MANIFEST"
  | "INCOMPATIBLE_ENGINE"
  | "UNSAFE_PATH"
  | "SYMLINK_NOT_ALLOWED"
  | "LIMIT_EXCEEDED"
  | "RESERVED_PUBLISHER"
  | "PUBLISHER_MISMATCH"
  | "INVALID_CATALOG"
  | "CATALOG_COMMIT_MISMATCH"
  | "CATALOG_HASH_MISMATCH"
  | "GIT_FAILED"
  | "PLUGIN_EXISTS"
  | "PLUGIN_NOT_FOUND"
  | "REVIEW_CHANGED"
  | "CONTENT_CHANGED"
  | "STATE_CORRUPT";

export class PluginError extends Error {
  constructor(
    public readonly code: PluginErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "PluginError";
  }
}

export function fail(code: PluginErrorCode, message: string, details?: unknown): never {
  throw new PluginError(code, message, details);
}
