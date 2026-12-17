import { id } from "@chorux/core";

export class EpochCancelledError extends Error {
  constructor(public readonly reason: string, public readonly epoch: number) {
    super(`Run cancelled (epoch ${epoch}): ${reason}`);
    this.name = "EpochCancelledError";
  }
}

/**
 * Monotonic epoch fence + immediate AbortController for instant cancellation (<1ms).
 * Once cancelled, no subsequent dispatches on the old epoch are permitted.
 */
export class EpochFence {
  private _epoch: number;
  private _cancelled = false;
  private _cancelReason: string | undefined;
  private controller = new AbortController();
  private readonly listeners = new Set<(reason: string, epoch: number) => void>();

  constructor(initialEpoch = 1, parentSignal?: AbortSignal) {
    this._epoch = Math.max(1, initialEpoch);
    if (parentSignal) {
      if (parentSignal.aborted) {
        this.cancel("parent_aborted");
      } else {
        parentSignal.addEventListener("abort", () => this.cancel("parent_aborted"), { once: true });
      }
    }
  }

  get epoch(): number {
    return this._epoch;
  }

  get cancelled(): boolean {
    return this._cancelled;
  }

  get cancelReason(): string | undefined {
    return this._cancelReason;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  onCancel(cb: (reason: string, epoch: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  cancel(reason = "cancelled"): number {
    if (this._cancelled) return this._epoch;
    this._cancelled = true;
    this._cancelReason = reason;
    this._epoch += 1;
    this.controller.abort(new EpochCancelledError(reason, this._epoch));
    for (const cb of this.listeners) {
      try {
        cb(reason, this._epoch);
      } catch {
        // ignore listener failure during fence trip
      }
    }
    return this._epoch;
  }

  assertActive(): void {
    if (this._cancelled || this.controller.signal.aborted) {
      throw new EpochCancelledError(this._cancelReason ?? "aborted", this._epoch);
    }
  }
}

export interface ResourceLease {
  token: string;
  ownerId: string;
  resourceKeys: string[];
  acquiredAt: number;
  expiresAt: number;
  revoked: boolean;
}

export type LeaseCheckResult =
  | { ok: true }
  | { ok: false; reason: "lease_missing" | "lease_revoked" | "lease_expired" };

/**
 * Shared resource arbiter across sessions.
 * Always locks multi-resource sets in sorted key order to prevent deadlocks,
 * and rejects expired or revoked leases before any mutating dispatch.
 */
export class ResourceLeaseArbiter {
  private readonly activeByKey = new Map<string, ResourceLease>();
  private readonly leasesByToken = new Map<string, ResourceLease>();
  private readonly waiters = new Map<string, Array<() => void>>();

  async acquire(
    ownerId: string,
    rawKeys: readonly string[],
    options: { ttlMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ResourceLease> {
    const resourceKeys = [...new Set(rawKeys.map((k) => k.trim()).filter(Boolean))].sort();
    const ttlMs = options.ttlMs ?? 30_000;
    const timeoutMs = options.timeoutMs ?? 10_000;
    const deadline = performance.now() + timeoutMs;

    for (let i = 0; i < resourceKeys.length; i++) {
      const key = resourceKeys[i];
      while (true) {
        options.signal?.throwIfAborted();
        this.pruneExpired(key);
        const existing = this.activeByKey.get(key);
        if (!existing) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          // Roll back keys acquired so far before failing
          for (let j = 0; j < i; j++) {
            this.activeByKey.delete(resourceKeys[j]);
          }
          throw new Error(`Timed out waiting for resource lock: ${key}`);
        }
        await this.waitForKey(key, Math.min(remaining, Math.max(10, existing.expiresAt - Date.now() + 5)), options.signal);
      }
      // Placeholder claim while acquiring remaining sorted keys
      const placeholder: ResourceLease = {
        token: "pending",
        ownerId,
        resourceKeys: [key],
        acquiredAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
        revoked: false,
      };
      this.activeByKey.set(key, placeholder);
    }

    const nowMs = Date.now();
    const lease: ResourceLease = {
      token: id("lease"),
      ownerId,
      resourceKeys,
      acquiredAt: nowMs,
      expiresAt: nowMs + ttlMs,
      revoked: false,
    };
    this.leasesByToken.set(lease.token, lease);
    for (const key of resourceKeys) {
      this.activeByKey.set(key, lease);
    }
    return lease;
  }

  assertValid(lease: ResourceLease | null | undefined, nowMs = Date.now()): LeaseCheckResult {
    if (!lease) return { ok: false, reason: "lease_missing" };
    const stored = this.leasesByToken.get(lease.token);
    if (!stored || stored.revoked || lease.revoked) {
      return { ok: false, reason: "lease_revoked" };
    }
    if (nowMs >= stored.expiresAt) {
      this.revoke(stored.token);
      return { ok: false, reason: "lease_expired" };
    }
    for (const key of stored.resourceKeys) {
      if (this.activeByKey.get(key)?.token !== stored.token) {
        return { ok: false, reason: "lease_revoked" };
      }
    }
    return { ok: true };
  }

  revoke(token: string): boolean {
    const lease = this.leasesByToken.get(token);
    if (!lease) return false;
    lease.revoked = true;
    this.leasesByToken.delete(token);
    for (const key of lease.resourceKeys) {
      if (this.activeByKey.get(key)?.token === token) {
        this.activeByKey.delete(key);
        this.wakeKey(key);
      }
    }
    return true;
  }

  release(lease: ResourceLease | null | undefined): void {
    if (!lease) return;
    this.revoke(lease.token);
  }

  activeLockCount(): number {
    return this.activeByKey.size;
  }

  private pruneExpired(key: string): void {
    const existing = this.activeByKey.get(key);
    if (existing && (existing.revoked || Date.now() >= existing.expiresAt)) {
      if (existing.token !== "pending") {
        this.revoke(existing.token);
      } else {
        this.activeByKey.delete(key);
        this.wakeKey(key);
      }
    }
  }

  private waitForKey(key: string, maxWaitMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const list = this.waiters.get(key);
        if (list) {
          const idx = list.indexOf(done);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.waiters.delete(key);
        }
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const list = this.waiters.get(key);
        if (list) {
          const idx = list.indexOf(done);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.waiters.delete(key);
        }
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(done, Math.max(5, maxWaitMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      const list = this.waiters.get(key) ?? [];
      list.push(done);
      this.waiters.set(key, list);
    });
  }

  private wakeKey(key: string): void {
    const list = this.waiters.get(key);
    if (!list?.length) return;
    const next = list.shift();
    if (list.length === 0) this.waiters.delete(key);
    next?.();
  }
}
