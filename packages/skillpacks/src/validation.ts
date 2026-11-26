import { createHash } from "node:crypto";
import { SkillPackError } from "./errors";
import {
  SKILLPACK_SCHEMA_VERSION,
  STARTER_PERSONA_PATH,
  type CatalogEntry,
  type ManifestReview,
  type PackSkill,
  type ReleaseInput,
  type ReviewStatus,
  type SkillPackManifest,
  type SkillPackTarget,
  type ValidatedRelease,
} from "./types";

export const MAX_PERSONA_BYTES = 64 * 1024;
export const MAX_STUB_BYTES = 4 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] };

class Checker {
  constructor(private readonly path: string, readonly issues: ValidationIssue[] = []) {}
  add(message: string, path = this.path): void { this.issues.push({ path, message }); }
  child(path: string): Checker { return new Checker(`${this.path}.${path}`, this.issues); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keys(check: Checker, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) check.add(`Unknown field "${key}"`);
  }
}

function text(check: Checker, value: unknown, label: string, max: number): value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    check.add(`${label} must be a non-empty string`);
    return false;
  }
  if (value.length > max) check.add(`${label} must be at most ${max} characters`);
  if (value.includes("\0")) check.add(`${label} must not contain NUL bytes`);
  return true;
}

export function isSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && SLUG.test(value);
}

export function isExactVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && SEMVER.test(value);
}

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function slug(check: Checker, value: unknown, label: string): value is string {
  if (!isSlug(value)) check.add(`${label} must be a lowercase kebab-case slug (max 64 characters)`);
  return isSlug(value);
}

function version(check: Checker, value: unknown, label: string): value is string {
  if (!isExactVersion(value)) check.add(`${label} must be an exact semantic version; ranges are not allowed`);
  return isExactVersion(value);
}

function review(check: Checker, value: unknown): value is ManifestReview {
  if (!isRecord(value)) {
    check.add("review must be an object");
    return false;
  }
  keys(check, value, ["status", "reviewedBy", "reviewedAt", "notes"]);
  const statuses: ReviewStatus[] = ["pending", "approved", "rejected"];
  if (typeof value.status !== "string" || !statuses.includes(value.status as ReviewStatus)) {
    check.add("review.status must be pending, approved, or rejected");
  }
  const terminal = value.status === "approved" || value.status === "rejected";
  if (terminal) {
    text(check, value.reviewedBy, "review.reviewedBy", 128);
    if (typeof value.reviewedAt !== "string" || !isCanonicalIso(value.reviewedAt)) {
      check.add("review.reviewedAt must be a canonical ISO-8601 UTC timestamp");
    }
  } else if (value.reviewedBy !== undefined || value.reviewedAt !== undefined) {
    check.add("pending reviews must not have reviewer metadata");
  }
  if (value.notes !== undefined) text(check, value.notes, "review.notes", 2_000);
  return true;
}

function isCanonicalIso(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function guide(check: Checker, value: unknown): value is { topic: string } {
  if (!isRecord(value)) {
    check.add("guide must be an object");
    return false;
  }
  keys(check, value, ["topic"]);
  slug(check, value.topic, "guide.topic");
  return true;
}

function base(check: Checker, value: Record<string, unknown>, kind: "skill" | "pack"): void {
  if (value.schemaVersion !== SKILLPACK_SCHEMA_VERSION) check.add(`schemaVersion must be ${SKILLPACK_SCHEMA_VERSION}`);
  if (value.kind !== kind) check.add(`kind must be ${kind}`);
  slug(check, value.id, "id");
  version(check, value.version, "version");
  text(check, value.name, "name", 80);
  text(check, value.description, "description", 1_000);
  slug(check, value.publisher, "publisher");
  review(check, value.review);
}

function packSkill(check: Checker, value: unknown, index: number): value is PackSkill {
  const item = check.child(`skills[${index}]`);
  if (!isRecord(value)) {
    item.add("skill must be an object");
    return false;
  }
  keys(item, value, ["schemaVersion", "id", "version", "name", "description", "publisher", "review", "guide"]);
  if (value.schemaVersion !== SKILLPACK_SCHEMA_VERSION) item.add(`schemaVersion must be ${SKILLPACK_SCHEMA_VERSION}`);
  slug(item, value.id, "id");
  version(item, value.version, "version");
  text(item, value.name, "name", 80);
  text(item, value.description, "description", 1_000);
  slug(item, value.publisher, "publisher");
  if (!isRecord(value.review)) item.add("review must be an object");
  else if (value.review.status !== "approved") item.add("pack skills must inherit the pack's approved review");
  else {
    keys(item.child("review"), value.review, ["status"]);
  }
  guide(item, value.guide);
  return true;
}

export function validateManifest(input: unknown): ValidationResult<SkillPackManifest> {
  const check = new Checker("manifest");
  if (!isRecord(input)) return { ok: false, issues: [{ path: "manifest", message: "Manifest must be an object" }] };
  if (input.kind === "skill") {
    keys(check, input, ["schemaVersion", "kind", "id", "version", "name", "description", "publisher", "review", "guide"]);
    base(check, input, "skill");
    guide(check, input.guide);
  } else if (input.kind === "pack") {
    keys(check, input, ["schemaVersion", "kind", "id", "version", "name", "description", "publisher", "review", "skills", "persona"]);
    base(check, input, "pack");
    if (!Array.isArray(input.skills)) {
      check.add("skills must be an array");
    } else {
      if (input.skills.length < 2 || input.skills.length > 6) check.add("A pack must contain 2–6 skills");
      const ids = new Set<string>();
      input.skills.forEach((skill, index) => {
        packSkill(check, skill, index);
        if (isRecord(skill) && typeof skill.id === "string") {
          if (ids.has(skill.id)) check.add(`Duplicate skill id "${skill.id}"`, `manifest.skills[${index}].id`);
          ids.add(skill.id);
        }
      });
    }
    const persona = check.child("persona");
    if (!isRecord(input.persona)) {
      persona.add("persona must declare exactly one starter persona file");
    } else {
      keys(persona, input.persona, ["path", "sha256", "bytes"]);
      if (input.persona.path !== STARTER_PERSONA_PATH) persona.add(`path must be ${STARTER_PERSONA_PATH}`);
      if (!isSha256(input.persona.sha256)) persona.add("sha256 must be a lowercase SHA-256 digest");
      if (!Number.isInteger(input.persona.bytes) || (input.persona.bytes as number) < 1 || (input.persona.bytes as number) > MAX_PERSONA_BYTES) {
        persona.add(`bytes must be an integer from 1 to ${MAX_PERSONA_BYTES}`);
      }
    }
  } else {
    check.add('kind must be "skill" or "pack"');
  }
  if (check.issues.length) return { ok: false, issues: check.issues };
  return { ok: true, value: input as unknown as SkillPackManifest };
}

export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function byteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

/** Stable JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined && typeof item !== "function" && typeof item !== "symbol") out[key] = sortJson(item);
    }
    return out;
  }
  return value;
}

export function releaseDigest(manifest: SkillPackManifest, files: readonly { path: string; sha256: string; bytes: number }[]): string {
  return sha256(canonicalJson({
    schemaVersion: SKILLPACK_SCHEMA_VERSION,
    manifest,
    files: [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  }));
}

export function validateRelease(input: unknown, expectedDigest?: string): ValidationResult<ValidatedRelease> {
  const check = new Checker("release");
  if (!isRecord(input)) return { ok: false, issues: [{ path: "release", message: "Release must be an object" }] };
  keys(check, input, ["manifest", "files", "digest"]);
  const parsed = validateManifest(input.manifest);
  if (!parsed.ok) check.issues.push(...parsed.issues.map((issue) => ({ ...issue, path: `release.${issue.path}` })));
  const rawFiles = input.files ?? {};
  if (!isRecord(rawFiles)) check.add("files must be a path-to-text record", "release.files");
  const files: ValidatedRelease["files"] = [];
  if (isRecord(rawFiles)) {
    for (const path of Object.keys(rawFiles).sort()) {
      const fileCheck = check.child(`files[${JSON.stringify(path)}]`);
      const content = rawFiles[path];
      if (path !== STARTER_PERSONA_PATH) fileCheck.add(`Only ${STARTER_PERSONA_PATH} is allowed; skill code and guides are not catalog payloads`, "release.files");
      if (typeof content !== "string") {
        fileCheck.add("file content must be text");
        continue;
      }
      const bytes = byteLength(content);
      if (bytes < 1) fileCheck.add("file content must not be empty", "release.files");
      if (bytes > MAX_PERSONA_BYTES) fileCheck.add(`file content must not exceed ${MAX_PERSONA_BYTES} bytes`, "release.files");
      if (content.includes("\0")) fileCheck.add("file content must not contain NUL bytes", "release.files");
      files.push({ path, content, sha256: sha256(content), bytes });
    }
  }
  if (parsed.ok) {
    const manifest = parsed.value;
    if (manifest.kind === "skill" && files.length) check.add("A standalone skill release must not contain files", "release.files");
    if (manifest.kind === "pack") {
      const persona = files.find((file) => file.path === STARTER_PERSONA_PATH);
      if (!persona) check.add(`Pack release is missing ${STARTER_PERSONA_PATH}`, "release.files");
      if (files.length !== 1) check.add("A pack release must contain exactly one starter persona file", "release.files");
      if (persona && (persona.sha256 !== manifest.persona.sha256 || persona.bytes !== manifest.persona.bytes)) {
        check.add("Starter persona bytes do not match the manifest declaration", "release.files");
      }
    }
  }
  if (input.digest !== undefined && !isSha256(input.digest)) check.add("digest must be a lowercase SHA-256 digest", "release.digest");
  if (check.issues.length || !parsed.ok) return { ok: false, issues: check.issues };
  const digest = releaseDigest(parsed.value, files);
  if (input.digest !== undefined && input.digest !== digest) check.add("Release digest does not match its contents", "release.digest");
  if (expectedDigest !== undefined && expectedDigest !== digest) check.add("Release bytes do not match the pinned catalog digest", "release.digest");
  if (check.issues.length) return { ok: false, issues: check.issues };
  return { ok: true, value: { manifest: parsed.value, files, digest } };
}

export function createRelease(input: ReleaseInput): ValidatedRelease {
  const result = validateRelease(input);
  if (!result.ok) throw new SkillPackError("INVALID_MANIFEST", "Invalid skill-pack release", result.issues.map((issue) => `${issue.path}: ${issue.message}`));
  return result.value;
}

export function validateTarget(input: unknown): ValidationResult<SkillPackTarget> {
  const check = new Checker("target");
  if (!isRecord(input)) return { ok: false, issues: [{ path: "target", message: "Target must be an object" }] };
  keys(check, input, ["kind", "id", "version"]);
  if (input.kind !== "skill" && input.kind !== "pack") check.add('kind must be "skill" or "pack"');
  slug(check, input.id, "id");
  version(check, input.version, "version");
  if (check.issues.length) return { ok: false, issues: check.issues };
  return { ok: true, value: input as unknown as SkillPackTarget };
}

export function requireTarget(input: unknown): SkillPackTarget {
  const result = validateTarget(input);
  if (!result.ok) throw new SkillPackError("INVALID_TARGET", "Invalid skill-pack target", result.issues.map((issue) => `${issue.path}: ${issue.message}`));
  return result.value;
}

export function validateCatalogEntry(input: unknown): ValidationResult<CatalogEntry> {
  const check = new Checker("catalog");
  if (!isRecord(input)) return { ok: false, issues: [{ path: "catalog", message: "Catalog entry must be an object" }] };
  keys(check, input, ["target", "digest", "name", "description", "publisher", "review", "source"]);
  const target = validateTarget(input.target);
  if (!target.ok) check.issues.push(...target.issues.map((issue) => ({ ...issue, path: `catalog.${issue.path}` })));
  if (!isSha256(input.digest)) check.add("digest must be a lowercase SHA-256 digest");
  text(check, input.name, "name", 80);
  text(check, input.description, "description", 1_000);
  slug(check, input.publisher, "publisher");
  review(check, input.review);
  if (input.source !== undefined) {
    if (!isRecord(input.source)) check.add("source must be an object", "catalog.source");
    else {
      keys(check.child("source"), input.source, ["transport", "uri", "ref"]);
      if (input.source.transport !== "fetch" && input.source.transport !== "clone") check.add('source.transport must be "fetch" or "clone"', "catalog.source");
      text(check, input.source.uri, "source.uri", 2_048);
      if (input.source.ref !== undefined) text(check, input.source.ref, "source.ref", 256);
    }
  }
  if (check.issues.length) return { ok: false, issues: check.issues };
  return { ok: true, value: input as unknown as CatalogEntry };
}

export function requireCatalogEntry(input: unknown): CatalogEntry {
  const result = validateCatalogEntry(input);
  if (!result.ok) throw new SkillPackError("INVALID_CATALOG", "Invalid catalog entry", result.issues.map((issue) => `${issue.path}: ${issue.message}`));
  return result.value;
}

export function sameTarget(a: SkillPackTarget, b: SkillPackTarget): boolean {
  return a.kind === b.kind && a.id === b.id && a.version === b.version;
}

export function targetKey(target: SkillPackTarget): string {
  return `${target.kind}:${target.id}`;
}

export function assertReviewMatches(entry: CatalogEntry, manifest: SkillPackManifest): void {
  const a = entry.review;
  const b = manifest.review;
  if (a.status !== b.status || a.reviewedBy !== b.reviewedBy || a.reviewedAt !== b.reviewedAt || a.notes !== b.notes) {
    throw new SkillPackError("DIGEST_MISMATCH", "Catalog review metadata does not match the pinned release");
  }
}

export function packSkills(manifest: SkillPackManifest): PackSkill[] {
  if (manifest.kind === "pack") return manifest.skills;
  return [{
    schemaVersion: SKILLPACK_SCHEMA_VERSION,
    id: manifest.id,
    version: manifest.version,
    name: manifest.name,
    description: manifest.description,
    publisher: manifest.publisher,
    review: manifest.review,
    guide: manifest.guide,
  }];
}
