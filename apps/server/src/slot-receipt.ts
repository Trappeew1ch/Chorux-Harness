import { readFileSync } from "node:fs";
import { join } from "node:path";

// Opt-in prechecks only. Never copy arbitrary shell output into a model prompt.
export function readSlot(stdout: string): string | undefined {
  return /^CHORUX_SLOT=(\d{4}-\d{2}-\d{2}-(?:[01]\d|2[0-3]|morning|midday|evening|night|extra[123]))$/m.exec(stdout)?.[1];
}

export function slotPrompt(prompt: string, slot: string): string {
  if (prompt.startsWith("[Threads v1]") && readSlot("CHORUX_SLOT=" + slot) === slot) {
    return prompt + "\nСервер уже закрепил слот " + slot + ". Сначала выполни python3 growth.py brief " + slot +
      ". После сверки в профиле вызови python3 growth.py done " + slot + " URL 'текст поста'. Не запускай precheck и не освобождай заявку.";
  }
  const hour = slot.slice(11);
  return [
    prompt.replaceAll("./slot.sh done $(date +%H)", "./slot.sh done " + hour + " '<URL>'")
      .replaceAll("./slot.sh fail $(date +%H)", "./slot.sh fail " + hour),
    "Слот " + slot + " уже взят сервером. Не запускай precheck повторно. Час фиксирован, даже при переходе в следующий час.",
    "Приоритет — один основной пост. Бери готовый текст из очереди, проверь источник и наличие файла до открытия браузера. Не трать более двух правок на стиль. Если факт не подтверждён, пропусти его.",
    "При открытии обязательно укажи url. После открытия дождись исчезновения заставки. При ошибке в цепочке действий проверь уже выполненные шаги. Не повторяй цепочку целиком.",
    "Проверь профиль на дубликат до отправки. Сразу после проверки опубликованного поста вызови ./slot.sh done " + hour + " '<URL>' с реальной ссылкой на него, затем запиши её в журнал. При неопределённом исходе не повторяй отправку, не освобождай заявку. Сообщи о блокере.",
    "Не делай дополнительных действий, пока нет подтверждения основного результата. Отчёт — только подтверждённые ссылки или причина остановки.",
  ].join("\n");
}

export function verifiedSlot(cwd: string, slot: string): boolean {
  if (readSlot("CHORUX_SLOT=" + slot) !== slot) return false;
  try {
    const record = JSON.parse(readFileSync(join(cwd, "data", "slots", slot + ".ok"), "utf8"));
    return record.slot === slot && typeof record.url === "string" && /^https:\/\/[^\s]+$/.test(record.url);
  } catch { return false; }
}
