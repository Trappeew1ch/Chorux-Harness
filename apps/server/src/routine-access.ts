import type { AutomationRunResult, ChatMessage } from "@chorux/core";

export const accessInstructions = [
  "Before an account action check the current site and signed-in identity in this bot's assigned browser profile.",
  "If sign-in or verification is required, use Browser request_user once with kind login or verification and stop.",
  "Never include passwords, codes or tokens in reports. After a handoff check the current account, slot and destination first.",
  "Do not replay an uncertain write. Report UNVERIFIED on its own first line if you cannot confirm a write.",
].join(" ");

type Gate = "needs_login" | "needs_verification" | "needs_user";
export function accessGate(messages: ChatMessage[], previousId?: string): Gate | undefined {
  const start = messages.findLastIndex(m => m.id === previousId || (m.role === "user" && m.meta?.kind === "user"));
  for (let i = messages.length - 1; i > start; i--) {
    for (const p of [...messages[i]!.parts].reverse()) {
      if (p.type !== "tool_result" || p.name !== "Browser" || p.isError) continue;
      try {
        const page = JSON.parse(p.content);
        if (page.status !== "waiting_for_user") return;
        if (page.kind === "manual") return "needs_user";
        return page.kind === "verification" || /captcha|капч|2fa|verification|код подтверждения|проверк/iu.test(page.reason)
          ? "needs_verification" : page.kind === "login" || /sign.?in|log.?in|войд|вход|авториз/iu.test(page.reason)
          ? "needs_login" : "needs_user";
      } catch { return; }
    }
  }
}

export function routineBlock(text: string, gate?: Gate): AutomationRunResult | undefined {
  const report = text.replace(/[*_`]/g, "").trim();
  const outcome = gate ?? (
    /^(?:UNVERIFIED|исход не подтверждён|результат не подтверждён)(?:\s|[.:]|$)/iu.test(report) ? "unverified"
    : /^(?:LOGINWALL|нужен вход|требуется (?:вход|авторизация)|please sign in|login required)|(?:не опубликовал|пропускаю|не опубликован|не вышел).{0,110}(?:разлогин|нужен вход|гостевой экран|сессия (?:слетела|истекла|не авторизована))/iu.test(report) ? "needs_login"
    : /^(?:требуется проверка|пройдите (?:re)?captcha|verification required)/iu.test(report) ? "needs_verification"
    : undefined);
  if (!outcome) return;
  const error = {
    needs_login: "Войдите в нужный аккаунт в браузере бота и продолжите задачу.",
    needs_verification: "Завершите проверку в браузере бота и продолжите задачу.",
    needs_user: "Завершите ручной шаг в браузере бота.",
    unverified: "Сначала проверьте результат в аккаунте. Не повторяйте отправку вслепую.",
  }[outcome];
  return { ok: false, skipped: true, outcome, error };
}

export function providerHold(code?: string): AutomationRunResult | undefined {
  if (!code || !["rate_limit", "timeout", "unavailable", "connection_refused"].includes(code)) return;
  return { ok: false, skipped: true, outcome: "waiting_service",
    error: "Сервис модели недоступен или достигнут лимит. Следующая плановая попытка не раньше чем через 15 минут." };
}
