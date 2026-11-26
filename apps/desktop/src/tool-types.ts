import type { RuntimeFailure } from "@chorux/core";
import type { Risk } from "./types";

export interface ToolResultLike {
  content: string;
  isError?: boolean;
  failure?: RuntimeFailure;
  attachments?: Array<{ kind: string; path: string; mediaType?: string; label?: string }>;
  metadata?: Record<string, unknown>;
}

export interface AttachmentRef {
  kind: string;
  path: string;
  mediaType?: string;
  label?: string;
}

export type { Risk };
