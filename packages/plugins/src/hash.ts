import { createHash } from "node:crypto";
import { fail } from "./errors";
import { SHA_RE, safeRelativePath } from "./validation";
import type { SnapshotFile } from "./types";

export const sha256 = (bytes: string | Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Canonical payload hash used by catalogs. For each UTF-8 relative path in
 * lexical order: path, NUL, decimal byte length, NUL, exact bytes, NUL.
 * Length framing makes the encoding unambiguous.
 */
export function contentHashForSnapshot(files: readonly SnapshotFile[]): string {
  const paths = new Set<string>();
  const sorted = files.map((file) => {
    const path = safeRelativePath(file.path, "snapshot path");
    if (paths.has(path)) fail("INVALID_MANIFEST", `duplicate snapshot path: ${path}`);
    paths.add(path);
    return { path, bytes: file.bytes };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of sorted) {
    hash.update(file.path, "utf8");
    hash.update("\0");
    hash.update(String(file.bytes.byteLength), "utf8");
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

export function normalizeContentHash(value: unknown): string {
  if (typeof value !== "string") fail("INVALID_CATALOG", "contentHash must be a string");
  const match = /^sha256:([0-9a-fA-F]{64})$/.exec(value);
  if (!match) fail("INVALID_CATALOG", "contentHash must be sha256:<64 lowercase hex characters>");
  return `sha256:${match[1].toLowerCase()}`;
}

export function normalizeCommit(value: unknown): string {
  if (typeof value !== "string" || !SHA_RE.test(value)) {
    fail("INVALID_CATALOG", "commit must be a full 40- or 64-character SHA");
  }
  return value.toLowerCase();
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}

export function reviewHash(review: unknown): string {
  return sha256(stableJson(review));
}
