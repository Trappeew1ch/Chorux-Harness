import { fail } from "./errors";
import { DEFAULT_LIMITS, type PluginLimits } from "./types";

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail("INVALID_MANIFEST", `${label} must be an object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    fail("INVALID_MANIFEST", `${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

export function onlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail("INVALID_MANIFEST", `${label}.${key} is not supported in tier one`);
  }
}

export function requiredKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  label: string,
): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail("INVALID_MANIFEST", `${label}.${key} is required`);
  }
}

export function text(
  value: unknown,
  label: string,
  max: number,
  options: { nonempty?: boolean; multiline?: boolean; pattern?: RegExp } = {},
): string {
  if (typeof value !== "string") fail("INVALID_MANIFEST", `${label} must be a string`);
  if (options.nonempty !== false && value.length === 0) fail("INVALID_MANIFEST", `${label} must not be empty`);
  if (value.length > max) fail("LIMIT_EXCEEDED", `${label} exceeds ${max} characters`);
  const controls = options.multiline ? /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\0-\x1f\x7f]/;
  if (controls.test(value)) fail("INVALID_MANIFEST", `${label} contains control characters`);
  if (options.pattern && !options.pattern.test(value)) fail("INVALID_MANIFEST", `${label} has an invalid format`);
  return value;
}

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const COMMAND_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function pluginId(value: unknown): string {
  const id = text(value, "manifest.id", 128, { pattern: PLUGIN_ID_RE });
  return id;
}

export function commandId(value: unknown): string {
  return text(value, "command.id", 64, { pattern: COMMAND_ID_RE });
}

export function toolName(value: unknown): string {
  return text(value, "command tool", 64, { pattern: TOOL_NAME_RE });
}

export function safeRelativePath(value: unknown, label: string): string {
  const raw = text(value, label, 240, { pattern: /^[^\0]+$/ });
  if (
    raw.startsWith("/") ||
    raw.includes("\\") ||
    /^[A-Za-z]:/.test(raw) ||
    raw.endsWith("/")
  ) {
    fail("UNSAFE_PATH", `${label} must be a normalized relative path`);
  }
  const segments = raw.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.toLowerCase() === ".git",
    )
  ) {
    fail("UNSAFE_PATH", `${label} contains traversal or a reserved path segment`);
  }
  return segments.join("/");
}

export function resolveLimits(overrides?: Partial<PluginLimits>): PluginLimits {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof PluginLimits>) {
    const value = overrides?.[key];
    if (value === undefined) continue;
    const max = key === "gitTimeoutMs" ? 600_000 : key === "gitOutputBytes" ? 16 * 1024 * 1024 : 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
      fail("LIMIT_EXCEEDED", `limits.${key} must be an integer between 1 and ${max}`);
    }
  }
  return limits;
}

interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(value: string): SemVer | null {
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  const prerelease = match[4]?.split(".");
  if (prerelease?.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prerelease ?? [],
  };
}

function compareSemver(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNumber = /^\d+$/.test(left);
    const rightNumber = /^\d+$/.test(right);
    if (leftNumber && rightNumber) return Number(left) < Number(right) ? -1 : 1;
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

interface PartialVersion {
  semver: SemVer;
  parts: number;
}

function partialVersion(raw: string): PartialVersion | null {
  const match = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z.-]+))?$/.exec(raw);
  if (!match) return null;
  const parts = match[3] === undefined ? (match[2] === undefined ? 1 : 2) : 3;
  if (match[4] && parts !== 3) return null;
  const semver = parseSemver(`${match[1]}.${match[2] ?? "0"}.${match[3] ?? "0"}${match[4] ? `-${match[4]}` : ""}`);
  return semver ? { semver, parts } : null;
}

interface Comparator {
  min?: SemVer;
  minInclusive?: boolean;
  max?: SemVer;
  maxInclusive?: boolean;
}

function upperFor(base: SemVer, parts: number): SemVer {
  if (parts === 1) return { major: base.major + 1, minor: 0, patch: 0, prerelease: [] };
  return { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] };
}

function parseComparator(raw: string): Comparator | null {
  const token = raw.trim();
  if (token === "" || token === "*" || token.toLowerCase() === "x") return {};
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  if (!match) return null;
  const operator = match[1] ?? "";
  const partial = partialVersion(match[2]);
  if (!partial) return null;
  const base = partial.semver;
  if (operator === "^") {
    let max: SemVer;
    if (base.major > 0) max = { major: base.major + 1, minor: 0, patch: 0, prerelease: [] };
    else if (base.minor > 0 || partial.parts === 1) max = { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] };
    else max = { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] };
    return { min: base, minInclusive: true, max, maxInclusive: false };
  }
  if (operator === "~") {
    const max = partial.parts === 1
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] };
    return { min: base, minInclusive: true, max, maxInclusive: false };
  }
  if (operator === ">=") return { min: base, minInclusive: true };
  if (operator === ">") {
    if (partial.parts < 3) return { min: upperFor(base, partial.parts), minInclusive: true };
    return { min: base, minInclusive: false };
  }
  if (operator === "<=") {
    if (partial.parts < 3) return { max: upperFor(base, partial.parts), maxInclusive: false };
    return { max: base, maxInclusive: true };
  }
  if (operator === "<") return { max: base, maxInclusive: false };
  if (partial.parts < 3) return { min: base, minInclusive: true, max: upperFor(base, partial.parts), maxInclusive: false };
  return { min: base, minInclusive: true, max: base, maxInclusive: true };
}

/** Supports exact/partial versions, comparators, caret, tilde, whitespace AND, and ||. */
export function validSemverRange(range: string): boolean {
  if (range.length === 0 || range.length > 256) return false;
  return range.split("||").every((alternative) => {
    const comparators = alternative.trim().split(/\s+/).map(parseComparator);
    return comparators.length > 0 && comparators.every((comparator) => comparator !== null);
  });
}

export function satisfiesSemver(version: string, range: string): boolean {
  const current = parseSemver(version);
  if (!current || range.length === 0 || range.length > 256) return false;
  return range.split("||").some((alternative) => {
    const comparators = alternative.trim().split(/\s+/).map(parseComparator);
    if (comparators.some((comparator) => comparator === null)) return false;
    return (comparators as Comparator[]).every((comparator) => {
      if (comparator.min) {
        const compared = compareSemver(current, comparator.min);
        if (compared < 0 || (compared === 0 && comparator.minInclusive === false)) return false;
      }
      if (comparator.max) {
        const compared = compareSemver(current, comparator.max);
        if (compared > 0 || (compared === 0 && comparator.maxInclusive === false)) return false;
      }
      return true;
    });
  });
}
