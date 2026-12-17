import type { Session } from "@chorux/core";

export interface PlanKv {
  tokens5h?: number;
  tokensWeek?: number;
  reset5hAt?: number;
  resetWeekAt?: number;
  dailyUsdLimit?: number;
  dailyBotTokenLimit?: number;
  botRunUsdLimit?: number;
  botRunTokenLimit?: number;
  botMaxTurns?: number;
  enforceLimits?: boolean;
  pauseBotsOnLimit?: boolean;
  botEconomyMode?: boolean;
  limitScope?: "bots_only" | "all";
  limitAction?: "downgrade" | "warn" | "pause";
}

export const DEFAULT_GUARDRAILS = {
  botRunUsdLimit: 2,
  botRunTokenLimit: 2_000_000,
  botMaxTurns: 35,
  enforceLimits: true,
  pauseBotsOnLimit: true,
  botEconomyMode: true,
  limitScope: "bots_only" as const,
  limitAction: "downgrade" as const,
};

export interface ResolvedGuardrails {
  dailyUsdLimit?: number;
  dailyBotTokenLimit?: number;
  botRunUsdLimit: number;
  botRunTokenLimit: number;
  botMaxTurns: number;
  enforceLimits: boolean;
  pauseBotsOnLimit: boolean;
  botEconomyMode: boolean;
  limitScope: "bots_only" | "all";
  limitAction: "downgrade" | "warn" | "pause";
}

export interface SpendUsageSnapshot {
  today: { tokens: number; costUsd: number };
  fiveHourTokens: number;
  weekTokens: number;
}

export interface SpendGuardDecision {
  blocked: boolean;
  downgrade?: boolean;
  warning?: string;
  reason?: string;
}

export function readGuardrailsFromPlan(plan: PlanKv): ResolvedGuardrails {
  const limitScope: "bots_only" | "all" = plan.limitScope === "all" ? "all" : "bots_only";
  const limitAction: "downgrade" | "warn" | "pause" =
    plan.limitAction === "pause" || plan.limitAction === "warn" || plan.limitAction === "downgrade"
      ? plan.limitAction
      : plan.pauseBotsOnLimit === false ? "warn" : DEFAULT_GUARDRAILS.limitAction;
  return {
    dailyUsdLimit: plan.dailyUsdLimit && plan.dailyUsdLimit > 0 ? plan.dailyUsdLimit : undefined,
    dailyBotTokenLimit: plan.dailyBotTokenLimit && plan.dailyBotTokenLimit > 0 ? plan.dailyBotTokenLimit : undefined,
    botRunUsdLimit: plan.botRunUsdLimit && plan.botRunUsdLimit > 0 ? plan.botRunUsdLimit : DEFAULT_GUARDRAILS.botRunUsdLimit,
    botRunTokenLimit: plan.botRunTokenLimit && plan.botRunTokenLimit > 0 ? plan.botRunTokenLimit : DEFAULT_GUARDRAILS.botRunTokenLimit,
    botMaxTurns: plan.botMaxTurns && plan.botMaxTurns > 0 ? plan.botMaxTurns : DEFAULT_GUARDRAILS.botMaxTurns,
    enforceLimits: plan.enforceLimits !== false,
    pauseBotsOnLimit: limitAction === "pause",
    botEconomyMode: plan.botEconomyMode !== false,
    limitScope,
    limitAction,
  };
}

export function evaluateSpendGuard(
  plan: PlanKv,
  usage: SpendUsageSnapshot,
  session?: Pick<Session, "meta">,
): SpendGuardDecision {
  const guardrails = readGuardrailsFromPlan(plan);
  if (!guardrails.enforceLimits) return { blocked: false };

  const isScheduledOrBot = Boolean(
    session?.meta?.automationId
    || session?.meta?.botId
    || session?.meta?.kind === "bot"
    || session?.meta?.proactive,
  );
  // Default scope protects interactive Chorux chats from ever being halted by background caps.
  if (guardrails.limitScope === "bots_only" && session && !isScheduledOrBot) {
    return { blocked: false };
  }

  let triggeredReason: string | undefined;
  if (guardrails.dailyBotTokenLimit !== undefined && usage.today.tokens >= guardrails.dailyBotTokenLimit) {
    triggeredReason = `Daily bot token threshold (${(guardrails.dailyBotTokenLimit / 1_000_000).toFixed(1)}M) reached (${(usage.today.tokens / 1_000_000).toFixed(1)}M used today).`;
  }
  if (!triggeredReason && guardrails.dailyUsdLimit !== undefined && usage.today.costUsd >= guardrails.dailyUsdLimit) {
    triggeredReason = `Daily estimated spend threshold ($${guardrails.dailyUsdLimit.toFixed(2)}) reached ($${usage.today.costUsd.toFixed(2)} today).`;
  }
  if (!triggeredReason && plan.tokens5h && plan.tokens5h > 0 && usage.fiveHourTokens >= plan.tokens5h) {
    triggeredReason = `5-hour token threshold (${plan.tokens5h.toLocaleString()}) reached (${usage.fiveHourTokens.toLocaleString()} used).`;
  }
  if (!triggeredReason && plan.tokensWeek && plan.tokensWeek > 0 && usage.weekTokens >= plan.tokensWeek) {
    triggeredReason = `Weekly token threshold (${plan.tokensWeek.toLocaleString()}) reached (${usage.weekTokens.toLocaleString()} used).`;
  }
  if (!triggeredReason) return { blocked: false };

  if (guardrails.limitAction === "downgrade") {
    return { blocked: false, downgrade: true, warning: triggeredReason };
  }
  if (guardrails.limitAction === "warn") {
    return { blocked: false, warning: triggeredReason };
  }
  return { blocked: true, reason: `${triggeredReason} Adjust Bot Guardrails in Settings → Routing.` };
}
