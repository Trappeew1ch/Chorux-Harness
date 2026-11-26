import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SkillPackError } from "./errors";
import { isSha256, requireTarget } from "./validation";
import type { ShareRecord, SkillPackTarget } from "./types";

export const DEFAULT_SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const MAX_SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const SHA256 = /^[a-f0-9]{64}$/;

interface StoredShares {
  schemaVersion: 1;
  shares: ShareRecord[];
}

/** File-backed bearer-token store. Only SHA-256(token) is persisted. */
export class ShareTokenStore {
  private readonly file: string;

  constructor(
    directory: string,
    private readonly now: () => number = Date.now,
    private readonly generateToken: () => string = () => randomBytes(32).toString("base64url"),
  ) {
    this.file = join(resolve(directory), "shares.json");
  }

  create(target: SkillPackTarget, digest: string, ttlMs: number, now = this.now()): { token: string; record: ShareRecord } {
    const exact = requireTarget(target);
    if (!isSha256(digest)) throw new SkillPackError("INVALID_SHARE", "Share digest must be a lowercase SHA-256 digest");
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_SHARE_TTL_MS) {
      throw new SkillPackError("INVALID_SHARE", `Share ttlMs must be an integer from 1 to ${MAX_SHARE_TTL_MS}`);
    }
    if (!Number.isFinite(now)) throw new SkillPackError("INVALID_SHARE", "Share clock must return a finite timestamp");
    const state = this.read();
    let token = "";
    let tokenHash = "";
    for (let attempt = 0; attempt < 10; attempt++) {
      token = this.generateToken();
      if (typeof token !== "string" || !TOKEN.test(token)) throw new SkillPackError("INVALID_SHARE", "Token generator must return 16–128 URL-safe characters");
      tokenHash = hashToken(token);
      if (!state.shares.some((share) => share.tokenHash === tokenHash)) break;
      token = "";
    }
    if (!token) throw new SkillPackError("INVALID_SHARE", "Token generator did not produce a unique token");
    const record: ShareRecord = {
      tokenHash,
      target: { ...exact },
      digest,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    state.shares.push(record);
    this.write(state);
    return { token, record: { ...record, target: { ...record.target } } };
  }

  resolve(token: string, now = this.now()): ShareRecord {
    const record = this.read().shares.find((share) => share.tokenHash === hashToken(token));
    if (!record) throw new SkillPackError("SHARE_NOT_FOUND", "Share link was not found");
    if (record.revokedAt) throw new SkillPackError("SHARE_REVOKED", "Share link has been revoked");
    if (now >= Date.parse(record.expiresAt)) throw new SkillPackError("SHARE_EXPIRED", "Share link has expired");
    return cloneRecord(record);
  }

  revoke(token: string, now = this.now()): boolean {
    const state = this.read();
    const record = state.shares.find((share) => share.tokenHash === hashToken(token));
    if (!record || record.revokedAt || now >= Date.parse(record.expiresAt)) return false;
    record.revokedAt = new Date(now).toISOString();
    this.write(state);
    return true;
  }

  list(now = this.now()): ShareRecord[] {
    return this.read().shares
      .filter((share) => !share.revokedAt && now < Date.parse(share.expiresAt))
      .map(cloneRecord);
  }

  prune(now = this.now()): number {
    const state = this.read();
    const before = state.shares.length;
    state.shares = state.shares.filter((share) => now < Date.parse(share.expiresAt));
    const removed = before - state.shares.length;
    if (removed) this.write(state);
    return removed;
  }

  private read(): StoredShares {
    if (!existsSync(this.file)) return { schemaVersion: 1, shares: [] };
    const stat = lstatSync(this.file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new SkillPackError("INVALID_STATE", "Share store must be a regular file");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new SkillPackError("INVALID_STATE", "Share store contains invalid JSON");
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.shares)) {
      throw new SkillPackError("INVALID_STATE", "Share store has an unsupported schema");
    }
    const shares: ShareRecord[] = [];
    for (const item of parsed.shares) {
      if (!isRecord(item) || !SHA256.test(String(item.tokenHash)) || !isSha256(item.digest)) {
        throw new SkillPackError("INVALID_STATE", "Share store contains an invalid record");
      }
      const target = requireTarget(item.target);
      if (!isIso(item.createdAt) || !isIso(item.expiresAt) || (item.revokedAt !== undefined && !isIso(item.revokedAt))) {
        throw new SkillPackError("INVALID_STATE", "Share store contains an invalid timestamp");
      }
      shares.push({
        tokenHash: item.tokenHash as string,
        target,
        digest: item.digest,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        ...(item.revokedAt !== undefined ? { revokedAt: item.revokedAt } : {}),
      });
    }
    return { schemaVersion: 1, shares };
  }

  private write(state: StoredShares): void {
    const directory = resolve(this.file, "..");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(directory);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new SkillPackError("INVALID_STATE", "Share store directory must be a real directory");
    if (existsSync(this.file)) {
      const stat = lstatSync(this.file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new SkillPackError("INVALID_STATE", "Share store path must be a regular file");
    }
    const temp = `${this.file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temp, this.file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function cloneRecord(record: ShareRecord): ShareRecord {
  return { ...record, target: { ...record.target } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
