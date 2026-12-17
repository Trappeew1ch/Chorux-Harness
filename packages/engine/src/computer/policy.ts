import {
  id,
  redactUrl,
  redactValue,
  sha256,
  type Decision,
  type Intent,
  type IntentVerb,
} from "@chorux/core";

export interface ApprovalGrant {
  grantId: string;
  actorId: string;
  accountId: string;
  recipient?: string;
  verb: IntentVerb;
  resourceKey: string;
  contentDigest: string;
  attachmentsHash?: string;
  scope: string;
  expiresAt: number;
  epoch: number;
}

export interface PolicyEvaluationInput {
  intent: Intent;
  actorId: string;
  epoch: number;
  contentDigest: string;
  attachmentsHash?: string;
  nowMs?: number;
  requireGrantForLocalMutation?: boolean;
}

const READ_VERBS = new Set<IntentVerb>(["read", "extract", "wait"]);

export class ApprovalRegistry {
  private readonly grants = new Map<string, ApprovalGrant>();
  private readonly grantsByScopeKey = new Map<string, string[]>();

  issue(input: Omit<ApprovalGrant, "grantId">): ApprovalGrant {
    const grant: ApprovalGrant = {
      grantId: id("grant"),
      ...input,
    };
    this.grants.set(grant.grantId, grant);
    const scopeKey = `${grant.actorId}:${grant.verb}:${grant.resourceKey}`;
    const list = this.grantsByScopeKey.get(scopeKey) ?? [];
    list.push(grant.grantId);
    this.grantsByScopeKey.set(scopeKey, list);
    return grant;
  }

  revoke(grantId: string): boolean {
    return this.grants.delete(grantId);
  }

  revokeForEpoch(epoch: number): void {
    for (const [gid, grant] of this.grants) {
      if (grant.epoch <= epoch) this.grants.delete(gid);
    }
  }

  evaluate(input: PolicyEvaluationInput): Decision {
    const nowMs = input.nowMs ?? Date.now();
    const { intent } = input;
    const isReadOnly = READ_VERBS.has(intent.verb) && intent.mutating !== true;
    if (isReadOnly) {
      return {
        verdict: "allow",
        reason: "Read-only intent inside authorized scope",
        computedEffect: `${intent.verb}:${intent.resourceKey}`,
        scope: intent.resourceKey,
        expiresAt: nowMs + 60_000,
        digest: input.contentDigest,
        accountId: intent.accountId,
        actorId: input.actorId,
        epoch: input.epoch,
      };
    }

    const needsGrant = intent.verb === "commit"
      || Boolean(intent.recipient)
      || Boolean(input.requireGrantForLocalMutation);

    if (!needsGrant) {
      return {
        verdict: "allow",
        reason: "Local reversible step within verified workspace scope",
        computedEffect: `${intent.verb}:${intent.resourceKey}`,
        scope: intent.resourceKey,
        expiresAt: nowMs + 60_000,
        digest: input.contentDigest,
        accountId: intent.accountId,
        actorId: input.actorId,
        epoch: input.epoch,
      };
    }

    const scopeKey = `${input.actorId}:${intent.verb}:${intent.resourceKey}`;
    const candidateIds = this.grantsByScopeKey.get(scopeKey) ?? [];
    const candidates = candidateIds
      .map((gid) => this.grants.get(gid))
      .filter((g): g is ApprovalGrant => Boolean(g));

    if (candidates.length === 0) {
      return {
        verdict: "ask",
        reason: "No explicit approval grant for external or guarded mutation",
        computedEffect: `${intent.verb}:${intent.resourceKey}`,
        scope: intent.resourceKey,
        expiresAt: nowMs,
        digest: input.contentDigest,
        accountId: intent.accountId,
        actorId: input.actorId,
        epoch: input.epoch,
      };
    }

    let mismatchReason = "approval_mismatch";
    for (let i = candidates.length - 1; i >= 0; i--) {
      const g = candidates[i];
      if (g.accountId !== intent.accountId) {
        mismatchReason = `account_mismatch (approved ${g.accountId}, current ${intent.accountId})`;
        continue;
      }
      if ((g.recipient ?? undefined) !== (intent.recipient ?? undefined)) {
        mismatchReason = "recipient_mismatch";
        continue;
      }
      if (g.epoch !== input.epoch) {
        mismatchReason = "epoch_mismatch";
        continue;
      }
      if (nowMs > g.expiresAt) {
        mismatchReason = "approval_expired";
        continue;
      }
      if (g.contentDigest !== input.contentDigest) {
        mismatchReason = "content_digest_mismatch";
        continue;
      }
      if ((g.attachmentsHash ?? undefined) !== (input.attachmentsHash ?? undefined)) {
        mismatchReason = "attachments_hash_mismatch";
        continue;
      }
      return {
        verdict: "allow",
        reason: `Matched approval grant ${g.grantId}`,
        computedEffect: `${intent.verb}:${intent.resourceKey}`,
        scope: g.scope,
        expiresAt: g.expiresAt,
        digest: g.contentDigest,
        accountId: g.accountId,
        actorId: g.actorId,
        epoch: g.epoch,
      };
    }

    return {
      verdict: "deny",
      reason: `Approval invalidated: ${mismatchReason}`,
      computedEffect: `${intent.verb}:${intent.resourceKey}`,
      scope: intent.resourceKey,
      expiresAt: nowMs,
      digest: input.contentDigest,
      accountId: intent.accountId,
      actorId: input.actorId,
      epoch: input.epoch,
    };
  }
}

const SENSITIVE_FIELD_RE = /^(?:password|passwd|pass|secret|token|access_token|refresh_token|id_token|apiKey|api_key|cookie|set-cookie|authorization|credential|totp|privateKey|webhookSecret)$/i;
const OVERSIZED_DOM_FIELD_RE = /^(?:dom|rawDom|html|outerHTML|innerHTML|snapshot|pageSource|bodyHtml)$/i;

/**
 * Produces a redacted, bounded summary of tool input before SSE emission or SQLite persistence.
 * Strips/masks secrets, redacts URL tokens, and suppresses raw DOM dumps.
 */
export function sanitizeToolInput(toolName: string, input: unknown, depth = 0): unknown {
  if (depth > 6 || input === null || input === undefined) return input;
  if (typeof input === "string") {
    const redacted = String(redactValue(input));
    return redacted.length > 512 ? `${redacted.slice(0, 512)}…[redacted:${redacted.length}]` : redacted;
  }
  if (typeof input === "number" || typeof input === "boolean") return input;
  if (Array.isArray(input)) {
    return input.slice(0, 25).map((item) => sanitizeToolInput(toolName, item, depth + 1));
  }
  if (typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const isCredentialFill = toolName === "Browser" && obj.action === "fill_credential";
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE_FIELD_RE.test(k)) {
        out[k] = typeof v === "string" && v.length > 0 ? "[REDACTED]" : v;
        continue;
      }
      if (isCredentialFill && k === "text") {
        out[k] = "[REDACTED]";
        continue;
      }
      if (OVERSIZED_DOM_FIELD_RE.test(k) && typeof v === "string") {
        out[k] = `[OMITTED_DOM:${v.length}chars]`;
        continue;
      }
      if (k === "url" && typeof v === "string") {
        out[k] = redactUrl(v);
        continue;
      }
      out[k] = sanitizeToolInput(toolName, v, depth + 1);
    }
    return out;
  }
  return String(input);
}

export function computeIntentDigest(intent: Intent, slots: Record<string, unknown>): string {
  return sha256(JSON.stringify({
    stepId: intent.stepId,
    verb: intent.verb,
    resourceKey: intent.resourceKey,
    accountId: intent.accountId,
    expectedVersion: intent.expectedVersion ?? null,
    recipient: intent.recipient ?? null,
    slots,
  }));
}
