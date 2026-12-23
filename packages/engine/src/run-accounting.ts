import type { LiveRunUsage, RunSummary } from "@chorux/core";
import { estimateModelCost, ProviderFailure, type LlmProvider, type LlmStreamEvent } from "@chorux/llm";
import type { Storage } from "@chorux/storage";

type UsageEvent = Extract<LlmStreamEvent, { type: "usage" }>;
type Pricing = NonNullable<RunSummary["usage"]>["pricing"];
interface Account {
  tokens: number;
  tokensIn?: number;
  tokensOut?: number;
  cachedTokens?: number;
  turns?: number;
  model?: string;
  costUsd?: number;
  missingReceipts: number;
  reservedTokens?: number;
  pricing: Pricing | null;
}

export class RunAccounting {
  private totals: Account;
  private readonly key?: string;
  private lastTurn?: LiveRunUsage["lastTurn"];

  constructor(
    private readonly storage: Storage,
    private readonly sessionId: string,
    private readonly readLimit: () => number | null | undefined,
    workId?: string,
    private readonly readCostLimit?: () => number | null | undefined,
    private readonly readGlobalGuard?: () => { blocked: boolean; reason?: string } | undefined,
    private readonly trackBotUsage = false,
  ) {
    this.key = workId ? "run-accounting:" + workId : undefined;
    const initial: Account = {
      tokens: 0, tokensIn: 0, tokensOut: 0, cachedTokens: 0, turns: 0, costUsd: 0, missingReceipts: 0, pricing: null,
    };
    this.totals = this.key ? storage.getKV(this.key, initial) : initial;
  }

  availableOutput(input: number, max?: number): number | undefined {
    const globalGuard = this.readGlobalGuard?.();
    if (globalGuard?.blocked) {
      throw new ProviderFailure("budget_exhausted", globalGuard.reason ?? "Daily spend or token budget reached.");
    }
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
    const context = Math.max(input, cached, usage.contextTokens ?? input);
    const localRuntime = provider.profile?.wire === "compatible" && provider.profile?.toolProfile === "compact";
    const cost = !localRuntime && provider.id !== "chatgpt" && provider.id !== "mock"
      ? estimateModelCost(provider.model, context, output, cached) : undefined;
    const price = provider.id === "chatgpt" ? "subscription"
      : (provider.id === "mock" || localRuntime) ? "offline"
      : cost === undefined ? "unavailable" : "estimated";
    this.totals.tokens += context + output;
    this.totals.tokensIn = (this.totals.tokensIn ?? 0) + context;
    this.totals.tokensOut = (this.totals.tokensOut ?? 0) + output;
    this.totals.cachedTokens = (this.totals.cachedTokens ?? 0) + cached;
    this.totals.turns = (this.totals.turns ?? 0) + 1;
    this.totals.model = provider.model;
    this.totals.costUsd = (this.totals.costUsd ?? 0) + (cost ?? 0);
    this.lastTurn = { tokensIn: context, tokensOut: output, cachedTokens: cached, contextTokens: context, costUsd: cost };
    if (this.totals.pricing !== price) {
      this.totals.pricing = this.totals.pricing === null ? price : "unavailable";
    }
    this.storage.db.transaction(() => {
      this.storage.addUsage(this.sessionId, context, output, cost ?? 0, cached, connectionId);
      // Session summaries are overwritten and show only the last model after failover.
      // Keep aggregate receipts without prompts, account names or conversation IDs.
      if (this.trackBotUsage && ["deepseek-v4.1-flash", "subq-savant-1.4-free"].includes(provider.model)) {
        const day = new Date().toISOString().slice(0, 10);
        const key = `bot-model-usage:${day}:${connectionId}:${provider.model}`;
        const row = this.storage.getKV(key, { requests: 0, input: 0, cached: 0, output: 0 });
        this.storage.setKV(key, { requests: row.requests + 1, input: row.input + context,
          cached: row.cached + Math.min(cached, context), output: row.output + output });
      }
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

  /** Live breakdown of current-run and cumulative session tokens & cost for active telemetry UI. */
  liveSnapshot(): LiveRunUsage {
    const session = this.storage.sessionUsage(this.sessionId);
    const tokensIn = this.totals.tokensIn ?? 0;
    const tokensOut = this.totals.tokensOut ?? 0;
    const cachedTokens = this.totals.cachedTokens ?? 0;
    return {
      run: {
        tokensIn,
        tokensOut,
        cachedTokens,
        totalTokens: tokensIn + tokensOut || this.totals.tokens,
        costUsd: this.totals.costUsd ?? 0,
        turns: this.totals.turns ?? 0,
        missingReceipts: this.totals.missingReceipts,
        pricing: this.totals.pricing ?? "unavailable",
        tokenLimit: this.readLimit() ?? undefined,
        costBudgetUsd: this.readCostLimit?.() ?? undefined,
      },
      session: {
        tokensIn: session.tokensIn,
        tokensOut: session.tokensOut,
        cachedTokens: session.cachedTokens,
        totalTokens: session.tokensIn + session.tokensOut,
        costUsd: session.costUsd,
      },
      ...(this.lastTurn ? { lastTurn: this.lastTurn } : {}),
      ...(this.totals.model ? { model: this.totals.model } : {}),
    };
  }

  summary(): RunSummary["usage"] {
    if (!this.totals.tokens && !this.totals.missingReceipts && this.readLimit() == null) return undefined;
    return {
      tokens: this.totals.tokens,
      ...(this.totals.tokensIn !== undefined ? { tokensIn: this.totals.tokensIn } : {}),
      ...(this.totals.tokensOut !== undefined ? { tokensOut: this.totals.tokensOut } : {}),
      ...(this.totals.cachedTokens !== undefined ? { cachedTokens: this.totals.cachedTokens } : {}),
      ...(this.totals.costUsd !== undefined ? { costUsd: this.totals.costUsd } : {}),
      ...(this.totals.model ? { model: this.totals.model } : {}),
      tokenLimit: this.readLimit() ?? undefined,
      missingReceipts: this.totals.missingReceipts || undefined,
      reservedTokens: this.totals.reservedTokens || undefined,
      pricing: this.totals.pricing ?? "unavailable",
    };
  }
}
