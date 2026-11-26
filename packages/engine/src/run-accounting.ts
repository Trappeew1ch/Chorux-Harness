import type { RunSummary } from "@chorux/core";
import { estimateModelCost, ProviderFailure, type LlmProvider, type LlmStreamEvent } from "@chorux/llm";
import type { Storage } from "@chorux/storage";

type UsageEvent = Extract<LlmStreamEvent, { type: "usage" }>;
type Pricing = NonNullable<RunSummary["usage"]>["pricing"];
interface Account {
  tokens: number;
  costUsd?: number;
  missingReceipts: number;
  reservedTokens?: number;
  pricing: Pricing | null;
}

export class RunAccounting {
  private totals: Account;
  private readonly key?: string;

  constructor(
    private readonly storage: Storage,
    private readonly sessionId: string,
    private readonly readLimit: () => number | null | undefined,
    workId?: string,
    private readonly readCostLimit?: () => number | null | undefined,
  ) {
    this.key = workId ? "run-accounting:" + workId : undefined;
    const initial: Account = { tokens: 0, costUsd: 0, missingReceipts: 0, pricing: null };
    this.totals = this.key ? storage.getKV(this.key, initial) : initial;
  }

  availableOutput(input: number, max?: number): number | undefined {
    const costLimit = this.readCostLimit?.();
    if (costLimit != null && (this.totals.costUsd ?? 0) >= costLimit) {
      throw new ProviderFailure("budget_exhausted",
        `The goal cost budget ($${costLimit.toFixed(2)}) has been reached ($${(this.totals.costUsd ?? 0).toFixed(4)} spent).`);
    }
    const limit = this.readLimit();
    if (limit == null) return max;
    const unconfirmed = this.totals.reservedTokens ?? 0;
    const remaining = limit - this.totals.tokens - unconfirmed - Math.ceil(input);
    if (remaining < 1) throw new ProviderFailure("budget_exhausted",
      `The project token limit is ${limit.toLocaleString()}. This run has used ${this.totals.tokens.toLocaleString()}, and the next request would exceed the limit.`);
    return Math.min(remaining, max ?? 8192);
  }

  guardAttempt(input: number, max?: number): void {
    const available = this.availableOutput(input, max);
    if (max !== undefined && available !== undefined && available < max) {
      throw new ProviderFailure("budget_exhausted", "The remaining project budget cannot cover another attempt with this request.");
    }
  }

  receipt(provider: LlmProvider, connectionId: string, usage: UsageEvent): void {
    const input = Math.max(0, usage.inputTokens);
    const output = Math.max(0, usage.outputTokens);
    const cached = Math.max(0, usage.cachedTokens ?? 0);
    const context = Math.max(input, usage.contextTokens ?? input);
    const compatible = provider.profile?.wire === "compatible";
    const cost = !compatible && provider.id !== "chatgpt" && provider.id !== "mock"
      ? estimateModelCost(provider.model, context, output, cached) : undefined;
    const price = provider.id === "chatgpt" ? "subscription" : provider.id === "mock" ? "offline"
      : cost === undefined ? "unavailable" : "estimated";
    this.totals.tokens += context + output;
    this.totals.costUsd = (this.totals.costUsd ?? 0) + (cost ?? 0);
    if (this.totals.pricing !== price) {
      this.totals.pricing = this.totals.pricing === null ? price : "unavailable";
    }
    this.storage.db.transaction(() => {
      this.storage.addUsage(this.sessionId, input, output, cost ?? 0, cached, connectionId);
      this.persist();
    })();
  }

  missing(input: number, maxOutput?: number): void {
    this.totals.missingReceipts++;
    if (this.readLimit() != null) {
      this.totals.reservedTokens = (this.totals.reservedTokens ?? 0) + Math.ceil(input) + (maxOutput ?? 8192);
    }
    this.persist();
  }

  private persist(): void {
    if (this.key) this.storage.setKV(this.key, this.totals);
  }

  summary(): RunSummary["usage"] {
    if (!this.totals.tokens && !this.totals.missingReceipts && this.readLimit() == null) return undefined;
    return {
      tokens: this.totals.tokens, tokenLimit: this.readLimit() ?? undefined,
      missingReceipts: this.totals.missingReceipts || undefined,
      reservedTokens: this.totals.reservedTokens || undefined,
      pricing: this.totals.pricing ?? "unavailable",
    };
  }
}
