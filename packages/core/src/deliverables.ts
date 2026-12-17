export type TurnOutcomeKind = "work" | "code" | "mixed" | "chat";
export type DeliverableKind = "pdf" | "chart" | "table";
export type DeliverableFormat = "pdf" | "png" | "svg" | "csv" | "xlsx";

export type DeliverableVerificationReason =
  | "missing_file"
  | "empty_file"
  | "invalid_format"
  | "zero_denominator"
  | "totals_mismatch"
  | "missing_cyrillic_font"
  | "cyrillic_extraction_failed"
  | "layout_clipped"
  | "blank_page"
  | "renderer_unavailable"
  | "cancelled"
  | "verification_failed";

export interface DeliverableFontInfo {
  name: string;
  embedded: boolean;
  subtype?: string;
}

export interface DeliverableVerification {
  ok: boolean;
  checkedAt: number;
  reason?: DeliverableVerificationReason;
  detail?: string;
  formatValid?: boolean;
  rowCount?: number;
  totalsChecked?: boolean;
  pageCount?: number;
  embeddedFonts?: DeliverableFontInfo[];
  hasCyrillicFont?: boolean;
  extractedTextLength?: number;
  cyrillicTextOk?: boolean;
  layoutBoundsOk?: boolean;
  pageWarnings?: string[];
}

export interface DeliverableRecord {
  id: string;
  sessionId: string;
  turn: number;
  slug: string;
  kind: DeliverableKind;
  format: DeliverableFormat;
  version: number;
  title: string;
  summary: string;
  source?: string;
  path: string;
  previewPath?: string;
  pagePreviewPaths?: string[];
  verified: boolean;
  verification: DeliverableVerification;
  createdAt: number;
}

export interface TurnOutcomeClassification {
  kind: TurnOutcomeKind;
  readOnlyReview: boolean;
  requiredDeliverables: DeliverableKind[];
  expectsCodeChanges: boolean;
  usedAttachmentContext: boolean;
  usedPriorDeliverableContext: boolean;
  reason: string;
}

export interface ClassifyTurnOutcomeInput {
  prompt: string;
  attachments?: Array<{ kind?: string; name?: string; path?: string; mediaType?: string }>;
  priorDeliverables?: DeliverableRecord[];
  priorTurnKind?: TurnOutcomeKind;
}

const DATA_EXT_RE = /\.(?:csv|tsv|xlsx?|ods|pdf)$/i;

const READ_ONLY_RESTRICTION_RE =
  /(без правок|без изменений|только ревью|только проверь|не меняй код|не редактируй|\bwithout edit(?:s|ing)?\b|\bno edits?\b|\bread[- ]?only\b)/iu;
const REVIEW_INTENT_RE =
  /(\/review\b|\bcode review\b|ревью|проверь\s+(?:diff|изменения|код)|inspect\s+diff)/iu;

const L = "[\\p{L}\\p{N}_]*";
const CODE_NOUN_RE = new RegExp(
  `(код(?:а|е|у|ом)?|функци${L}|модул${L}|класс${L}|метод${L}|скрипт${L}|тест${L}|юнит[- ]?тест${L}|экспорт${L}|генератор${L}|парсер${L}|расч[её]т${L}|алгоритм${L}|логик${L}|рефактор${L}|компонент${L}|роут${L}|эндпоинт${L}|репозитор${L}|\\bcode\\b|\\bfunction\\b|\\bmodule\\b|\\bclass\\b|\\bmethod\\b|\\bscript\\b|\\btests?\\b|\\bunit tests?\\b|\\bexport(?:er)?\\b|\\bgenerator\\b|\\bparser\\b|\\bcalculation\\b|\\blogic\\b|\\brefactor\\w*\\b|\\bcomponent\\b|\\bendpoint\\b)`,
  "iu",
);
const CODE_VERB_RE = new RegExp(
  `(исправ${L}|почин${L}|добав${L}\\s+в\\s+код|в\\s+код[еу]?\\b|напиш${L}\\s+код|реализу${L}|отрефактор${L}|поправ${L}\\s+(?:код|расч[её]т|экспорт|функц|тест)|добав${L}\\s+(?:\\S+\\s+){0,3}тест|\\bfix\\b|\\bimplement\\b|\\brefactor\\b|\\bpatch\\b|\\badd\\s+(?:\\S+\\s+){0,3}(?:to\\s+code|tests?|calculation)\\b|\\bwrite\\s+(?:the\\s+)?code\\b)`,
  "iu",
);
const CODE_FOR_ARTIFACT_RE = new RegExp(
  `(?:напиш${L}|сдела${L}|созда${L}|добав${L}|реализу${L}|поправ${L}|исправ${L}|\\bwrite\\b|\\bimplement\\b|\\badd\\b|\\bfix\\b|\\bcreate\\b)\\s+(?:\\S+\\s+){0,2}(?:код${L}|скрипт${L}|функци${L}|генератор${L}|экспорт${L}|\\bcode\\b|\\bscript\\b|\\bfunction\\b|\\bgenerator\\b|\\bexport\\b)(?:\\s+(?:для|по|к|\\bfor\\b|\\bto\\b))?`,
  "iu",
);

const OPEN_DELIVERABLE_VERB_RE = new RegExp(
  `(покаж${L}|прилож${L}|сдела${L}|собери|подготов${L}|сгенериру${L}|выгруз${L}|обнов${L}|пересобери|передела${L}|отда${L}|дай(?:\\s+мне|\\s+исходн${L})?|откро${L}|сформиру${L}|\\bshow\\b|\\battach\\b|\\bmake\\b|\\bbuild\\b|\\bcreate\\b|\\bprepare\\b|\\bgenerate\\b|\\bexport\\b|\\bupdate\\b|\\brebuild\\b|\\bregenerate\\b|\\bgive\\s+me\\b|\\bproduce\\b|\\brender\\b)`,
  "iu",
);

const PDF_TOKEN_RE = /(?:^|[^\p{L}])(pdf|пдф)(?:$|[^\p{L}])/iu;
const CHART_TOKEN_RE = new RegExp(`(график${L}|диаграмм${L}|чарт${L}|\\bcharts?\\b|\\bplots?\\b|\\bgraphs?\\b|\\bpng\\b|\\bsvg\\b)`, "iu");
const TABLE_TOKEN_RE = new RegExp(`(таблиц${L}|исходн${L}\\s+таблиц${L}|сводн${L}\\s+таблиц${L}|\\bcsv\\b|\\bxlsx\\b|\\bspreadsheet\\b|\\btables?\\b)`, "iu");
const REPORT_TOKEN_RE = new RegExp(`(отч[её]т${L}|\\breports?\\b)`, "iu");
const REBUILD_WORD_RE = new RegExp(`(пересобери|передела${L}|обнов${L}|перегенерир${L}|\\brebuild\\b|\\bregenerate\\b|\\brefresh\\b|\\bupdate\\b)`, "iu");
const ANALYSIS_VERB_RE = new RegExp(`(сравни${L}|проанализир${L}|посчита${L}|разбери|свед[ие]${L}|итог${L}|\\bcompare\\b|\\banaly[sz]e\\b|\\bcalculat\\w*\\b|\\bsummari[sz]e\\b)`, "iu");

function splitClauses(prompt: string): string[] {
  return prompt
    .split(/(?:[,.;\n]|(?:\s+(?:и|а также|затем|после этого|and|then|plus)\s+))/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function clauseTargetsCodeOnlyForArtifact(clause: string): boolean {
  if (!CODE_FOR_ARTIFACT_RE.test(clause)) return false;
  // If the same clause explicitly asks to show/attach/give an openable file too, it isn't code-only.
  if (/(покаж\w*|прилож\w*|дай\b|откро\w*|\bshow\b|\battach\b|\bgive\b)/i.test(clause)) return false;
  return true;
}

function detectExplicitDeliverables(prompt: string): DeliverableKind[] {
  const found = new Set<DeliverableKind>();
  const clauses = splitClauses(prompt);

  for (const clause of clauses) {
    if (clauseTargetsCodeOnlyForArtifact(clause)) continue;

    const hasOpenVerb = OPEN_DELIVERABLE_VERB_RE.test(clause) || OPEN_DELIVERABLE_VERB_RE.test(prompt);
    if (!hasOpenVerb) continue;

    if (PDF_TOKEN_RE.test(clause)) found.add("pdf");
    if (CHART_TOKEN_RE.test(clause)) found.add("chart");
    if (TABLE_TOKEN_RE.test(clause)) found.add("table");
    if (REPORT_TOKEN_RE.test(clause) && !found.has("pdf")) {
      // "собери отчёт" / "prepare a report" without explicit format defaults to PDF unless prior deliverables specify otherwise.
      if (!/исходн\w+\s+таблиц/i.test(clause)) found.add("pdf");
    }
  }

  return [...found];
}

function hasDataAttachment(attachments: ClassifyTurnOutcomeInput["attachments"]): boolean {
  if (!attachments?.length) return false;
  return attachments.some((item) => {
    if (item.kind === "pdf") return true;
    const name = `${item.name ?? ""} ${item.path ?? ""}`.trim();
    return DATA_EXT_RE.test(name);
  });
}

export function classifyTurnOutcome(input: ClassifyTurnOutcomeInput): TurnOutcomeClassification {
  const prompt = input.prompt.trim();
  const attachments = input.attachments ?? [];
  const priorDeliverables = input.priorDeliverables ?? [];

  if (!prompt && !attachments.length) {
    return {
      kind: "chat",
      readOnlyReview: false,
      requiredDeliverables: [],
      expectsCodeChanges: false,
      usedAttachmentContext: false,
      usedPriorDeliverableContext: false,
      reason: "Empty prompt without attachments.",
    };
  }

  // 1. Read-only code review (never widen permissions or require edits)
  if (
    /^\/review\b/i.test(prompt)
    || (READ_ONLY_RESTRICTION_RE.test(prompt) && (REVIEW_INTENT_RE.test(prompt) || CODE_NOUN_RE.test(prompt)))
  ) {
    return {
      kind: "code",
      readOnlyReview: true,
      requiredDeliverables: [],
      expectsCodeChanges: false,
      usedAttachmentContext: false,
      usedPriorDeliverableContext: false,
      reason: "Read-only review or diff inspection request.",
    };
  }

  const usedAttachmentContext = hasDataAttachment(attachments);
  let requiredDeliverables = detectExplicitDeliverables(prompt);
  let usedPriorDeliverableContext = false;

  // Inherit deliverable format(s) on follow-ups like "пересобери отчёт" / "rebuild the report"
  if (
    priorDeliverables.length > 0
    && REBUILD_WORD_RE.test(prompt)
    && (REPORT_TOKEN_RE.test(prompt) || /результат|deliverable|artifact|артефакт/iu.test(prompt))
  ) {
    const priorKinds = [...new Set(priorDeliverables.map((d) => d.kind))];
    requiredDeliverables = [...new Set([...priorKinds, ...requiredDeliverables])];
    if (priorKinds.length > 0) usedPriorDeliverableContext = true;
  } else if (
    priorDeliverables.length > 0
    && REPORT_TOKEN_RE.test(prompt)
    && OPEN_DELIVERABLE_VERB_RE.test(prompt)
    && !PDF_TOKEN_RE.test(prompt)
    && !CHART_TOKEN_RE.test(prompt)
    && !TABLE_TOKEN_RE.test(prompt)
  ) {
    const priorKinds = [...new Set(priorDeliverables.map((d) => d.kind))];
    requiredDeliverables = priorKinds;
    usedPriorDeliverableContext = true;
  }

  // Determine if code changes in the repo are expected.
  const clauses = splitClauses(prompt);
  let expectsCodeChanges = false;
  for (const clause of clauses) {
    if (CODE_FOR_ARTIFACT_RE.test(clause)) {
      expectsCodeChanges = true;
      continue;
    }
    if (CODE_VERB_RE.test(clause)) {
      expectsCodeChanges = true;
      continue;
    }
    // "исправь экспорт" / "fix calculation" / "add delta to code and test"
    if (/(исправ\w*|почин\w*|добав\w*|измен\w*|реализу\w*|\bfix\b|\badd\b|\bupdate\b|\bedit\b)/i.test(clause) && CODE_NOUN_RE.test(clause)) {
      expectsCodeChanges = true;
    }
  }

  // Analysis request with data attachment or analysis verb (e.g. "сравни недели") without code edits
  const hasAnalysisWork = ANALYSIS_VERB_RE.test(prompt) && (usedAttachmentContext || requiredDeliverables.length > 0 || priorDeliverables.length > 0);

  if (expectsCodeChanges && requiredDeliverables.length > 0) {
    return {
      kind: "mixed",
      readOnlyReview: false,
      requiredDeliverables,
      expectsCodeChanges: true,
      usedAttachmentContext,
      usedPriorDeliverableContext,
      reason: "Requests both workspace code changes and openable deliverable artifacts.",
    };
  }

  if (requiredDeliverables.length > 0 || (hasAnalysisWork && !expectsCodeChanges)) {
    return {
      kind: "work",
      readOnlyReview: false,
      requiredDeliverables,
      expectsCodeChanges: false,
      usedAttachmentContext,
      usedPriorDeliverableContext,
      reason: requiredDeliverables.length > 0
        ? `Requests verified deliverable(s): ${requiredDeliverables.join(", ")}.`
        : "Requests data analysis based on session sources.",
    };
  }

  if (expectsCodeChanges) {
    return {
      kind: "code",
      readOnlyReview: false,
      requiredDeliverables: [],
      expectsCodeChanges: true,
      usedAttachmentContext,
      usedPriorDeliverableContext,
      reason: "Requests workspace code or test changes.",
    };
  }

  // Generic development build fallback (files/ui/app/server/etc.)
  const genericDevTarget =
    /(файл|код|компонент|функци|тест|баг|сборк|депло|коммит|репозитор|проект|страниц|сайт|приложени|вёрстк|верстк|интерфейс|экран|кнопк|форм|дашборд|лендинг|сервер|бэкенд|фронтенд|\bfile\b|\brepo\b|\bproject\b|\bcomponent\b|\bpage\b|\bapp\b|\bui\b|\bserver\b|\bfrontend\b|\bbackend\b|\bbuild\b|\bdeploy\b)/i;
  if (genericDevTarget.test(prompt) && (OPEN_DELIVERABLE_VERB_RE.test(prompt) || CODE_VERB_RE.test(prompt))) {
    return {
      kind: "code",
      readOnlyReview: false,
      requiredDeliverables: [],
      expectsCodeChanges: true,
      usedAttachmentContext,
      usedPriorDeliverableContext,
      reason: "Standard software development build task.",
    };
  }

  return {
    kind: "chat",
    readOnlyReview: false,
    requiredDeliverables: [],
    expectsCodeChanges: false,
    usedAttachmentContext,
    usedPriorDeliverableContext,
    reason: "Conversational question or discussion.",
  };
}
