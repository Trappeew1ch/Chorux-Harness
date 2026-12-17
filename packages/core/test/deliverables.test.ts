import { describe, expect, test } from "bun:test";
import { classifyTurnOutcome, type DeliverableRecord } from "../src/deliverables";

const samplePdf: DeliverableRecord = {
  id: "del_1",
  sessionId: "sess_1",
  turn: 1,
  slug: "weekly-report",
  kind: "pdf",
  format: "pdf",
  version: 1,
  title: "Отчёт директору",
  summary: "Конверсия 50% -> 54,84%",
  path: "/tmp/deliverables/sess_1/v1/weekly-report.pdf",
  verified: true,
  verification: { ok: true, checkedAt: 1000, pageCount: 1 },
  createdAt: 1000,
};

const sampleChart: DeliverableRecord = {
  ...samplePdf,
  id: "del_2",
  slug: "weekly-chart",
  kind: "chart",
  format: "png",
  path: "/tmp/deliverables/sess_1/v1/weekly-chart.png",
};

describe("classifyTurnOutcome", () => {
  test("distinguishes code-about-PDF, openable PDF, and mixed fix+PDF in RU and EN", () => {
    const codeOnlyRu = classifyTurnOutcome({ prompt: "Напиши код для PDF" });
    expect(codeOnlyRu.kind).toBe("code");
    expect(codeOnlyRu.expectsCodeChanges).toBe(true);
    expect(codeOnlyRu.requiredDeliverables).toEqual([]);

    const codeOnlyEn = classifyTurnOutcome({ prompt: "Write code for PDF generation" });
    expect(codeOnlyEn.kind).toBe("code");
    expect(codeOnlyEn.expectsCodeChanges).toBe(true);
    expect(codeOnlyEn.requiredDeliverables).toEqual([]);

    const showPdfRu = classifyTurnOutcome({ prompt: "Покажи PDF" });
    expect(showPdfRu.kind).toBe("work");
    expect(showPdfRu.expectsCodeChanges).toBe(false);
    expect(showPdfRu.requiredDeliverables).toEqual(["pdf"]);

    const showPdfEn = classifyTurnOutcome({ prompt: "Show PDF report" });
    expect(showPdfEn.kind).toBe("work");
    expect(showPdfEn.expectsCodeChanges).toBe(false);
    expect(showPdfEn.requiredDeliverables).toEqual(["pdf"]);

    const mixedRu = classifyTurnOutcome({ prompt: "Исправь экспорт и приложи PDF" });
    expect(mixedRu.kind).toBe("mixed");
    expect(mixedRu.expectsCodeChanges).toBe(true);
    expect(mixedRu.requiredDeliverables).toEqual(["pdf"]);

    const mixedEn = classifyTurnOutcome({ prompt: "Fix the export script and attach PDF" });
    expect(mixedEn.kind).toBe("mixed");
    expect(mixedEn.expectsCodeChanges).toBe(true);
    expect(mixedEn.requiredDeliverables).toEqual(["pdf"]);
  });

  test("handles full multi-turn scenario without mode switches", () => {
    const turn1 = classifyTurnOutcome({
      prompt: "Сравни недели, сделай график и PDF директору",
      attachments: [{ kind: "text", name: "weekly_metrics.csv", path: "/tmp/weekly_metrics.csv" }],
    });
    expect(turn1.kind).toBe("work");
    expect(turn1.usedAttachmentContext).toBe(true);
    expect(turn1.requiredDeliverables).toContain("chart");
    expect(turn1.requiredDeliverables).toContain("pdf");

    const turn2 = classifyTurnOutcome({
      prompt: "Добавь в код расчёт дельты и тест",
      priorDeliverables: [sampleChart, samplePdf],
      priorTurnKind: "work",
    });
    expect(turn2.kind).toBe("code");
    expect(turn2.expectsCodeChanges).toBe(true);
    expect(turn2.requiredDeliverables).toEqual([]);

    const turn3 = classifyTurnOutcome({
      prompt: "Обнови PDF с дельтой и дай исходную таблицу",
      priorDeliverables: [sampleChart, samplePdf],
      priorTurnKind: "code",
    });
    expect(turn3.kind).toBe("work");
    expect(turn3.requiredDeliverables).toContain("pdf");
    expect(turn3.requiredDeliverables).toContain("table");
  });

  test("inherits prior deliverable formats on rebuild requests and keeps read-only review safe", () => {
    const rebuild = classifyTurnOutcome({
      prompt: "Пересобери отчёт",
      priorDeliverables: [sampleChart, samplePdf],
      priorTurnKind: "code",
    });
    expect(rebuild.kind).toBe("work");
    expect(rebuild.usedPriorDeliverableContext).toBe(true);
    expect(rebuild.requiredDeliverables).toEqual(["chart", "pdf"]);

    const review = classifyTurnOutcome({
      prompt: "Сделай ревью diff без правок",
    });
    expect(review.kind).toBe("code");
    expect(review.readOnlyReview).toBe(true);
    expect(review.expectsCodeChanges).toBe(false);
    expect(review.requiredDeliverables).toEqual([]);
  });
});
