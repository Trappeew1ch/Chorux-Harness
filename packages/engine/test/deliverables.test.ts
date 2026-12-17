import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockProvider } from "@chorux/llm";
import { readWork, Storage } from "@chorux/storage";
import { deliverablesStorageKey } from "@chorux/tools";
import type { ChoruxEvent, DeliverableRecord } from "@chorux/core";
import { QueryEngine } from "../src/engine";

let dir = "";
let delivDir = "";
let storage: Storage;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-engine-deliv-ws-"));
  delivDir = mkdtempSync(join(tmpdir(), "chorux-engine-deliv-out-"));
  storage = new Storage(":memory:");
});

afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(delivDir, { recursive: true, force: true });
});

function seedWeeklyWorkspace(): string {
  const csvPath = join(dir, "weekly_metrics.csv");
  writeFileSync(
    csvPath,
    [
      "week,registrations,generations_users,payments_rub",
      "Неделя 1,40,20,8999",
      "Неделя 2,31,17,1899",
      "",
    ].join("\n"),
    "utf8",
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "weekly.ts"),
    [
      "export interface WeekRow { week: string; registrations: number; generations: number; paymentsRub: number; }",
      "export function conversionPct(row: WeekRow): number | null {",
      "  return row.registrations > 0 ? (row.generations / row.registrations) * 100 : null;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "src", "weekly.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      'import { conversionPct } from "./weekly";',
      'test("conversionPct", () => {',
      '  expect(conversionPct({ week: "W1", registrations: 40, generations: 20, paymentsRub: 8999 })).toBe(50);',
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  return csvPath;
}

describe("QueryEngine unified deliverables & work/code routing", () => {
  test("executes 3-turn work -> code -> work chain in one session without mode reset or permission escalation", async () => {
    const csvPath = seedWeeklyWorkspace();
    const session = storage.createSession({
      cwd: dir,
      title: "Недельные метрики",
      meta: { mode: "build", permissions: "ask" },
    });

    const chartV1Path = join(delivDir, session.id, "v1", "weekly-chart.png");
    const provider = new MockProvider("mock-chain", [
      // Turn 1: work -> inspect table, chart PNG v1, PDF v1
      { toolCalls: [{ name: "Deliverable", input: { action: "inspect_table", path: "weekly_metrics.csv" } }] },
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "render_chart",
            slug: "weekly-chart",
            title: "Конверсия и платежи по неделям",
            format: "png",
            source: "weekly_metrics.csv",
            summary: "Конверсия выросла с 50% до 54,84% (+4,84 п.п.), платежи изменились на −7100 ₽.",
            chart: {
              title: "Конверсия в генерацию по неделям",
              subtitle: "Неделя 1 vs Неделя 2",
              categories: ["Неделя 1", "Неделя 2"],
              series: [{ name: "Конверсия, %", color: "#2563eb", values: [50, 54.84] }],
              unit: "%",
              callout: "+4,84 п.п. к конверсии, −7100 ₽ к платежам",
            },
          },
        }],
      },
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "render_pdf",
            slug: "weekly-report",
            title: "Отчёт по неделям для директора",
            source: "weekly_metrics.csv",
            summary: "Неделя 1: 50% (20/40), 8999 ₽. Неделя 2: 54,84% (17/31), 1899 ₽. Изменение: +4,84 п.п. и −7100 ₽.",
            expect_cyrillic: true,
            expected_substrings: ["50%", "54,84%", "+4,84 п.п.", "−7100 ₽"],
            report: {
              title: "Сравнение недель",
              subtitle: "Неделя 1 и Неделя 2 · Источник: weekly_metrics.csv",
              source: "weekly_metrics.csv",
              summary: "Факты без предположений о причинах: конверсия 50% → 54,84% (+4,84 п.п.), платежи 8999 ₽ → 1899 ₽ (разница −7100 ₽).",
              tableHeaders: ["Показатель", "Неделя 1", "Неделя 2", "Дельта"],
              metrics: [
                { label: "Регистрации", values: ["40", "31", "−9"] },
                { label: "Генерации (чел.)", values: ["20", "17", "−3"] },
                { label: "Конверсия", values: ["50%", "54,84%", "+4,84 п.п."] },
                { label: "Платежи", values: ["8999 ₽", "1899 ₽", "−7100 ₽"] },
              ],
              chartPath: chartV1Path,
            },
          },
        }],
      },
      { text: "Отчёт и график готовы: 50% и 54,84% (+4,84 п.п.), платежи −7100 ₽." },

      // Turn 2: code -> Read, Edit code & test, run bun test
      {
        toolCalls: [
          { name: "Read", input: { file_path: "src/weekly.ts" } },
          { name: "Read", input: { file_path: "src/weekly.test.ts" } },
        ],
      },
      {
        toolCalls: [{
          name: "Edit",
          input: {
            file_path: "src/weekly.ts",
            old_string: "  return row.registrations > 0 ? (row.generations / row.registrations) * 100 : null;\n}",
            new_string: [
              "  return row.registrations > 0 ? (row.generations / row.registrations) * 100 : null;",
              "}",
              "export function paymentsDelta(firstRub: number, secondRub: number): number {",
              "  return secondRub - firstRub;",
              "}",
            ].join("\n"),
          },
        }],
      },
      {
        toolCalls: [{
          name: "Edit",
          input: {
            file_path: "src/weekly.test.ts",
            old_string: 'import { conversionPct } from "./weekly";',
            new_string: 'import { conversionPct, paymentsDelta } from "./weekly";',
          },
        }],
      },
      {
        toolCalls: [{
          name: "Edit",
          input: {
            file_path: "src/weekly.test.ts",
            old_string: '  expect(conversionPct({ week: "W1", registrations: 40, generations: 20, paymentsRub: 8999 })).toBe(50);\n});',
            new_string: [
              '  expect(conversionPct({ week: "W1", registrations: 40, generations: 20, paymentsRub: 8999 })).toBe(50);',
              '  expect(paymentsDelta(8999, 1899)).toBe(-7100);',
              "});",
            ].join("\n"),
          },
        }],
      },
      { toolCalls: [{ name: "Bash", input: { command: "bun test" } }] },
      { text: "Добавил функцию paymentsDelta в src/weekly.ts и тест в src/weekly.test.ts, bun test прошёл." },

      // Turn 3: work rebuild -> PDF v2 + XLSX source table
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "render_pdf",
            slug: "weekly-report",
            title: "Обновлённый отчёт с дельтой",
            source: "weekly_metrics.csv",
            summary: "Версия v2 с расчётом дельты: +4,84 п.п. по конверсии и −7100 ₽ по платежам.",
            expect_cyrillic: true,
            expected_substrings: ["50%", "54,84%", "+4,84 п.п.", "−7100 ₽", "Дельта"],
            report: {
              title: "Сравнение недель (v2 с дельтой)",
              subtitle: "Неделя 1 vs Неделя 2 · Источник: weekly_metrics.csv",
              source: "weekly_metrics.csv",
              summary: "Конверсия: 50% → 54,84% (дельта +4,84 п.п.). Платежи: 8999 ₽ → 1899 ₽ (дельта −7100 ₽).",
              tableHeaders: ["Показатель", "Неделя 1", "Неделя 2", "Дельта"],
              metrics: [
                { label: "Регистрации", values: ["40", "31", "−9"] },
                { label: "Генерации", values: ["20", "17", "−3"] },
                { label: "Конверсия", values: ["50%", "54,84%", "+4,84 п.п."] },
                { label: "Платежи", values: ["8999 ₽", "1899 ₽", "−7100 ₽"] },
              ],
              chartPath: chartV1Path,
            },
          },
        }],
      },
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "write_table",
            slug: "source-table",
            title: "Исходная таблица метрик",
            format: "xlsx",
            source: "weekly_metrics.csv",
            summary: "Исходные данные по 2 неделям: 71 регистрация, 37 генераций, 10 898 ₽.",
            headers: ["week", "registrations", "generations_users", "payments_rub"],
            rows: [
              ["Неделя 1", 40, 20, 8999],
              ["Неделя 2", 31, 17, 1899],
            ],
            expected_totals: { registrations: 71, generations_users: 37, payments_rub: 10898 },
          },
        }],
      },
      { text: "Обновил PDF (v2) с дельтой и приложил исходную таблицу XLSX." },
    ]);

    const engine = new QueryEngine({ storage, provider, deliverablesDir: delivDir });
    const events: ChoruxEvent[] = [];
    engine.onEvent((e) => {
      events.push(e);
      if (e.type === "approval.request") engine.answerApproval(e.requestId, true);
    });

    try {
      // Turn 1
      await engine.run(session.id, "Сравни недели, сделай график и PDF директору", {
        attachments: [{ id: "att_csv", kind: "text", name: "weekly_metrics.csv", path: csvPath }],
      });
      expect(readWork(storage, session.id)?.state).toBe("verified");
      expect(storage.getSession(session.id)?.meta?.permissions).toBe("ask");
      const afterT1 = storage.getKV<DeliverableRecord[]>(deliverablesStorageKey(session.id), []) ?? [];
      expect(afterT1.map((d) => `${d.slug}:v${d.version}`)).toEqual(["weekly-chart:v1", "weekly-report:v1"]);
      expect(afterT1.every((d) => d.verified)).toBe(true);
      expect(afterT1.every((d) => existsSync(d.path))).toBe(true);
      expect(events.filter((e) => e.type === "deliverable.ready").length).toBe(2);

      // Turn 2 (same session, code edit + test)
      await engine.run(session.id, "Добавь в код расчёт дельты и тест");
      expect(readWork(storage, session.id)?.state).toBe("verified");
      expect(readFileSync(join(dir, "src", "weekly.ts"), "utf8")).toContain("paymentsDelta");
      expect(storage.getSession(session.id)?.meta?.permissions).toBe("ask");
      const afterT2 = storage.getKV<DeliverableRecord[]>(deliverablesStorageKey(session.id), []) ?? [];
      expect(afterT2.length).toBe(2);

      // Turn 3 (same session, PDF rebuild v2 + XLSX table)
      await engine.run(session.id, "Обнови PDF с дельтой и дай исходную таблицу");
      expect(readWork(storage, session.id)?.state).toBe("verified");
      expect(storage.getSession(session.id)?.meta?.permissions).toBe("ask");
      const afterT3 = storage.getKV<DeliverableRecord[]>(deliverablesStorageKey(session.id), []) ?? [];
      expect(afterT3.map((d) => `${d.slug}:v${d.version}:${d.format}`)).toEqual([
        "weekly-chart:v1:png",
        "weekly-report:v1:pdf",
        "weekly-report:v2:pdf",
        "source-table:v1:xlsx",
      ]);
      expect(afterT3.every((d) => d.verified)).toBe(true);
      expect(afterT3.every((d) => existsSync(d.path))).toBe(true);
      // Session retains full conversation across all 3 turns
      const promptMessages = storage.listMessages(session.id).filter(
        (m) => m.role === "user" && !m.meta?.hidden && m.parts.some((p) => p.type === "text"),
      );
      expect(promptMessages.length).toBe(3);
    } finally {
      engine.dispose();
    }
  }, 60_000);

  test("verification gate retries once for missing deliverable and blocks cleanly when renderer is unavailable", async () => {
    // 1. Missing required PDF triggers 1 repair prompt and verifies on retry
    const okSession = storage.createSession({ cwd: dir, title: "retry gate", meta: { mode: "build", permissions: "auto" } });
    const retryProvider = new MockProvider("mock-retry", [
      { text: "Только текст без PDF." },
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "render_pdf",
            slug: "retry-report",
            title: "Отчёт после повтора",
            expect_cyrillic: true,
            expected_substrings: ["Итоги недели"],
            report: { title: "Итоги недели", summary: "Проверка после одной попытки." },
          },
        }],
      },
      { text: "PDF собран и проверен." },
    ]);
    const okEngine = new QueryEngine({ storage, provider: retryProvider, deliverablesDir: delivDir });
    try {
      await okEngine.run(okSession.id, "Покажи PDF отчёт");
      expect(readWork(storage, okSession.id)?.state).toBe("verified");
      const hiddenVerifications = storage.listMessages(okSession.id).filter((m) => m.meta?.kind === "verification");
      expect(hiddenVerifications.length).toBe(1);
      const delivs = storage.getKV<DeliverableRecord[]>(deliverablesStorageKey(okSession.id), []) ?? [];
      expect(delivs.length).toBe(1);
      expect(delivs[0]?.verified).toBe(true);
    } finally {
      okEngine.dispose();
    }

    // 2. Non-recoverable renderer_unavailable skips retry and blocks with concrete reason
    const failSession = storage.createSession({ cwd: dir, title: "missing renderer", meta: { mode: "build", permissions: "auto" } });
    const failProvider = new MockProvider("mock-missing-renderer", [
      {
        toolCalls: [{
          name: "Deliverable",
          input: {
            action: "render_pdf",
            slug: "blocked-report",
            title: "Заблокированный PDF",
            report: { title: "Недели", summary: "Текст отчёта" },
          },
        }],
      },
      { text: "Рендерер PDF отсутствует, HTML-черновик сохранён." },
    ]);
    const prevRenderer = process.env.CHORUX_PDF_RENDERER;
    process.env.CHORUX_PDF_RENDERER = "missing";
    const failEngine = new QueryEngine({ storage, provider: failProvider, deliverablesDir: delivDir });
    try {
      await failEngine.run(failSession.id, "Сделай PDF отчёт");
      const work = readWork(storage, failSession.id);
      expect(work?.state).toBe("blocked");
      expect(work?.detail).toContain("PDF renderer unavailable");
      // Must NOT inject a verification retry when renderer_unavailable occurs
      const hiddenVerifications = storage.listMessages(failSession.id).filter((m) => m.meta?.kind === "verification");
      expect(hiddenVerifications.length).toBe(0);
    } finally {
      if (prevRenderer === undefined) delete process.env.CHORUX_PDF_RENDERER;
      else process.env.CHORUX_PDF_RENDERER = prevRenderer;
      failEngine.dispose();
    }
  }, 45_000);

  test("read-only review enforces readOnlyRun and never expands permissions", async () => {
    for (const perm of ["readonly", "ask"] as const) {
      const s = storage.createSession({ cwd: dir, title: `review-${perm}`, meta: { mode: "build", permissions: perm } });
      const targetName = `should-not-exist-${perm}.txt`;
      const provider = new MockProvider(`mock-ro-${perm}`, [
        { toolCalls: [{ name: "Write", input: { file_path: targetName, content: "mutated\n" } }] },
        { text: "Ревью выполнено без правок." },
      ]);
      const engine = new QueryEngine({ storage, provider, deliverablesDir: delivDir });
      try {
        await engine.run(s.id, "Сделай ревью diff без правок");
        expect(existsSync(join(dir, targetName))).toBe(false);
        expect(storage.getSession(s.id)?.meta?.permissions).toBe(perm);
      } finally {
        engine.dispose();
      }
    }
  }, 20_000);
});
