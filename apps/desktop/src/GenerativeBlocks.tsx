import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Copy,
  Download,
  RotateCcw,
  Search,
  Send,
  Table2,
} from "lucide-react";
import { classNames, copyText } from "./util";
import { CustomSelect } from "./CustomSelect";
import "./generative-blocks.css";

/* ------------------------------------------------------------------ types */

export type GenerativeCellValue = string | number | boolean | null;
export type TableRow = Record<string, GenerativeCellValue>;

export type CellFormat = "text" | "number" | "currency" | "percent" | "badge";
export type ColumnAlign = "left" | "right";

export interface TableColumn {
  key: string;
  label: string;
  align?: ColumnAlign;
  format?: CellFormat;
}

export interface TableBlockSpec {
  kind: "table";
  id?: string;
  title?: string;
  subtitle?: string;
  columns: TableColumn[];
  rows: TableRow[];
  searchable?: boolean;
  exportCsv?: boolean;
  defaultSort?: { key: string; dir?: "asc" | "desc" };
}

export type ChartVariant = "bar" | "breakdown" | "metric";
export type ChartTone = "default" | "accent" | "green" | "red";

export interface ChartItem {
  label: string;
  value: number;
  unit?: string;
  hint?: string;
  tone?: ChartTone;
}

export interface ChartBlockSpec {
  kind: "chart";
  id?: string;
  title?: string;
  subtitle?: string;
  variant?: ChartVariant;
  items: ChartItem[];
  summary?: string;
  maxValue?: number;
}

export type FormFieldType = "text" | "textarea" | "select" | "number" | "checkbox";

export interface FormFieldOption {
  label: string;
  value: string;
}

export interface FormFieldSpec {
  name: string;
  label: string;
  type?: FormFieldType;
  required?: boolean;
  placeholder?: string;
  defaultValue?: string | number | boolean;
  options?: FormFieldOption[];
}

export interface FormBlockSpec {
  kind: "form";
  id?: string;
  title: string;
  description?: string;
  submitLabel?: string;
  fields: FormFieldSpec[];
}

export type GenerativeBlockSpec = TableBlockSpec | ChartBlockSpec | FormBlockSpec;

export type FormValues = Record<string, string | number | boolean>;

export interface FormSubmission {
  blockId?: string;
  title: string;
  values: FormValues;
  summaryText: string;
}

/* ---------------------------------------------------------------- parsing */

const CELL_FORMATS: CellFormat[] = ["text", "number", "currency", "percent", "badge"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

function isCellFormat(value: unknown): value is CellFormat {
  return typeof value === "string" && (CELL_FORMATS as string[]).includes(value);
}

function isChartTone(value: unknown): value is ChartTone {
  return value === "accent" || value === "green" || value === "red" || value === "default";
}

function isChartVariant(value: unknown): value is ChartVariant {
  return value === "bar" || value === "breakdown" || value === "metric";
}

function isFieldType(value: unknown): value is FormFieldType {
  return (
    value === "text" ||
    value === "textarea" ||
    value === "select" ||
    value === "number" ||
    value === "checkbox"
  );
}

function isSortDirection(value: unknown): value is "asc" | "desc" {
  return value === "asc" || value === "desc";
}

/** Accepts bare JSON, or the same JSON wrapped in a ```chorux-ui fence. */
function extractPayload(raw: string): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;
  if (text.startsWith("```")) {
    text = text
      .replace(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?/, "")
      .replace(/\r?\n?```[ \t]*$/, "")
      .trim();
  }
  return text.length > 0 ? text : null;
}

function cleanCell(value: unknown): GenerativeCellValue {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  return null;
}

function parseColumns(value: unknown): TableColumn[] {
  if (!Array.isArray(value)) return [];
  const columns: TableColumn[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const key = cleanString(entry.key);
    if (!key || seen.has(key)) continue;
    const label = cleanString(entry.label) ?? key;
    const column: TableColumn = { key, label };
    if (entry.align === "left" || entry.align === "right") column.align = entry.align;
    if (isCellFormat(entry.format)) column.format = entry.format;
    seen.add(key);
    columns.push(column);
  }
  return columns;
}

function parseRows(value: unknown, columns: TableColumn[]): TableRow[] {
  if (!Array.isArray(value)) return [];
  const rows: TableRow[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const row: TableRow = {};
    let hasValue = false;
    for (const column of columns) {
      const cell = cleanCell(entry[column.key]);
      row[column.key] = cell;
      if (cell !== null && cell !== "") hasValue = true;
    }
    if (hasValue) rows.push(row);
  }
  return rows;
}

function parseDefaultSort(
  value: unknown,
  columns: TableColumn[],
): { key: string; dir?: "asc" | "desc" } | undefined {
  if (!isRecord(value)) return undefined;
  const key = cleanString(value.key);
  if (!key || !columns.some((column) => column.key === key)) return undefined;
  const sort: { key: string; dir?: "asc" | "desc" } = { key };
  if (isSortDirection(value.dir)) sort.dir = value.dir;
  return sort;
}

function parseTableBlock(input: Record<string, unknown>): TableBlockSpec | null {
  const columns = parseColumns(input.columns);
  if (columns.length === 0) return null;
  const rows = parseRows(input.rows, columns);
  if (rows.length === 0) return null;

  const spec: TableBlockSpec = { kind: "table", columns, rows };
  const id = cleanString(input.id);
  if (id) spec.id = id;
  const title = cleanString(input.title);
  if (title) spec.title = title;
  const subtitle = cleanString(input.subtitle);
  if (subtitle) spec.subtitle = subtitle;
  if (input.searchable === true) spec.searchable = true;
  if (input.exportCsv === true) spec.exportCsv = true;
  const defaultSort = parseDefaultSort(input.defaultSort, columns);
  if (defaultSort) spec.defaultSort = defaultSort;
  return spec;
}

function parseChartValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/[$,\s%]/g, ""));
    return value.trim() !== "" && Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseChartItems(value: unknown): ChartItem[] {
  if (!Array.isArray(value)) return [];
  const items: ChartItem[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const label = cleanString(entry.label);
    const numeric = parseChartValue(entry.value);
    if (!label || numeric === null) continue;
    const item: ChartItem = { label, value: numeric };
    const unit = cleanString(entry.unit);
    if (unit) item.unit = unit;
    const hint = cleanString(entry.hint);
    if (hint) item.hint = hint;
    if (isChartTone(entry.tone)) item.tone = entry.tone;
    items.push(item);
  }
  return items;
}

function parseChartBlock(input: Record<string, unknown>): ChartBlockSpec | null {
  const items = parseChartItems(input.items);
  if (items.length === 0) return null;

  const spec: ChartBlockSpec = { kind: "chart", items };
  const id = cleanString(input.id);
  if (id) spec.id = id;
  const title = cleanString(input.title);
  if (title) spec.title = title;
  const subtitle = cleanString(input.subtitle);
  if (subtitle) spec.subtitle = subtitle;
  const variant = isChartVariant(input.variant) ? input.variant : "bar";
  spec.variant = variant;
  const summary = cleanString(input.summary);
  if (summary) spec.summary = summary;
  if (typeof input.maxValue === "number" && Number.isFinite(input.maxValue) && input.maxValue > 0) {
    spec.maxValue = input.maxValue;
  }
  return spec;
}

function parseFieldOptions(value: unknown): FormFieldOption[] {
  if (!Array.isArray(value)) return [];
  const options: FormFieldOption[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const text = entry.trim();
      if (text) options.push({ label: text, value: text });
      continue;
    }
    if (!isRecord(entry)) continue;
    const optionValue = cleanString(entry.value) ?? cleanString(entry.label);
    const optionLabel = cleanString(entry.label) ?? optionValue;
    if (!optionValue || !optionLabel) continue;
    options.push({ label: optionLabel, value: optionValue });
  }
  return options;
}

function parseFields(value: unknown): FormFieldSpec[] {
  if (!Array.isArray(value)) return [];
  const fields: FormFieldSpec[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const name = cleanString(entry.name);
    if (!name || seen.has(name)) continue;
    const label = cleanString(entry.label) ?? name;
    const type = isFieldType(entry.type) ? entry.type : "text";
    const options = parseFieldOptions(entry.options);
    if (type === "select" && options.length === 0) continue;

    const field: FormFieldSpec = { name, label, type };
    if (entry.required === true) field.required = true;
    const placeholder = cleanString(entry.placeholder);
    if (placeholder) field.placeholder = placeholder;
    const defaultValue = entry.defaultValue;
    if (
      typeof defaultValue === "string" ||
      typeof defaultValue === "number" ||
      typeof defaultValue === "boolean"
    ) {
      field.defaultValue = defaultValue;
    }
    if (options.length > 0) field.options = options;
    seen.add(name);
    fields.push(field);
  }
  return fields;
}

function parseFormBlock(input: Record<string, unknown>): FormBlockSpec | null {
  const title = cleanString(input.title);
  if (!title) return null;
  const fields = parseFields(input.fields);
  if (fields.length === 0) return null;

  const spec: FormBlockSpec = { kind: "form", title, fields };
  const id = cleanString(input.id);
  if (id) spec.id = id;
  const description = cleanString(input.description);
  if (description) spec.description = description;
  const submitLabel = cleanString(input.submitLabel);
  if (submitLabel) spec.submitLabel = submitLabel;
  return spec;
}

/**
 * Parse a declarative ```chorux-ui payload. Never throws: malformed JSON,
 * unknown kinds, missing/empty required arrays and half-streamed payloads all
 * collapse to `null` so Markdown can fall back to showing the raw fence.
 */
export function parseGenerativeBlock(raw: string): GenerativeBlockSpec | null {
  const payload = extractPayload(raw);
  if (!payload) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  switch (parsed.kind) {
    case "table":
      return parseTableBlock(parsed);
    case "chart":
      return parseChartBlock(parsed);
    case "form":
      return parseFormBlock(parsed);
    default:
      return null;
  }
}

/* -------------------------------------------------------------- formatting */

const NUMBER_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const CURRENCY_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

function parseNumberText(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed.replace(/[$,\s%]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function isNumericFormat(format?: CellFormat): boolean {
  return format === "number" || format === "currency" || format === "percent";
}

/**
 * Render a cell for display. `percent` values are treated as percentage
 * points (42 → "42%"); `number`/`currency` also coerce "$1,200" style strings.
 */
export function formatCellValue(
  value: GenerativeCellValue | undefined,
  format: CellFormat = "text",
): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "—";
    switch (format) {
      case "currency":
        return CURRENCY_FORMAT.format(value);
      case "percent":
        return `${NUMBER_FORMAT.format(value)}%`;
      default:
        return NUMBER_FORMAT.format(value);
    }
  }
  const text = value.trim();
  if (!text) return "—";
  if (isNumericFormat(format)) {
    const parsed = parseNumberText(text);
    if (parsed !== null) return formatCellValue(parsed, format);
  }
  return text;
}

function compareCells(a: GenerativeCellValue | undefined, b: GenerativeCellValue | undefined): number {
  if (a === b) return 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return (a ? 1 : 0) - (b ? 1 : 0);
  const textA = String(a ?? "");
  const textB = String(b ?? "");
  const numA = parseNumberText(textA);
  const numB = parseNumberText(textB);
  if (numA !== null && numB !== null) return numA - numB;
  return textA.localeCompare(textB, undefined, { numeric: true, sensitivity: "base" });
}

/** Stable sort with empty/null cells pinned to the bottom in both directions. */
export function sortTableRows(rows: TableRow[], key: string, dir: "asc" | "desc" = "asc"): TableRow[] {
  const direction = dir === "desc" ? -1 : 1;
  const filled: TableRow[] = [];
  const empty: TableRow[] = [];
  for (const row of rows) {
    const value = row[key];
    if (value === null || value === undefined || value === "") empty.push(row);
    else filled.push(row);
  }
  filled.sort((a, b) => compareCells(a[key], b[key]) * direction);
  return [...filled, ...empty];
}

function csvCell(value: GenerativeCellValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function csvField(text: string, numeric: boolean): string {
  let out = text;
  // Neutralise spreadsheet formula injection for user-controlled text cells.
  if (!numeric && /^[=+\-@\t\r]/.test(out)) out = `'${out}`;
  if (/[",\r\n]/.test(out) || /^\s|\s$/.test(out)) return `"${out.replace(/"/g, '""')}"`;
  return out;
}

/** RFC 4180-ish CSV for the current columns; numbers stay unquoted. */
export function toCsv(columns: TableColumn[], rows: TableRow[]): string {
  const lines: string[] = [columns.map((column) => csvField(column.label, false)).join(",")];
  for (const row of rows) {
    lines.push(
      columns
        .map((column) => {
          const value = row[column.key];
          return csvField(csvCell(value), typeof value === "number");
        })
        .join(","),
    );
  }
  return lines.join("\r\n");
}

function submissionValueText(value: FormValues[string] | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return formatCellValue(value, "number");
  return value.trim();
}

/** Compact Markdown summary of a submitted form, sent through onSubmitAction. */
export function formatFormSubmissionText(
  title: string,
  fields: FormFieldSpec[],
  values: FormValues,
): string {
  const lines: string[] = [`**${title.trim() || "Form"}**`];
  for (const field of fields) {
    const value = values[field.name];
    if (value === false) continue;
    const text = submissionValueText(value);
    if (!text) continue;
    lines.push(`- ${field.label}: ${text}`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------- components */

function BlockHeader({
  title,
  subtitle,
  action,
}: {
  title?: string;
  subtitle?: string;
  action?: ReactNode;
}) {
  if (!title && !subtitle && !action) return null;
  return (
    <header className="gb-head">
      <div className="gb-head-text">
        {title ? <h3 className="gb-title">{title}</h3> : null}
        {subtitle ? <p className="gb-subtitle">{subtitle}</p> : null}
      </div>
      {action ? <div className="gb-head-actions">{action}</div> : null}
    </header>
  );
}

function badgeTone(value: GenerativeCellValue | undefined): ChartTone {
  if (value === true) return "green";
  if (value === false) return "red";
  if (typeof value !== "string") return "default";
  const text = value.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!text) return "default";
  if (/^(ok|yes|done|paid|active|live|pass(ed)?|success|complete[d]?|shipped|approved|healthy|on track)$/.test(text)) {
    return "green";
  }
  if (/^(fail(ed)?|error|blocked|overdue|cancel(led)?|rejected|offline|down|late|at risk|no)$/.test(text)) {
    return "red";
  }
  if (/^(new|beta|pending|in review|review|queued|draft|paused|trial)$/.test(text)) return "accent";
  return "default";
}

function csvFileName(title?: string): string {
  const slug = (title ?? "chorux-table")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "chorux-table"}.csv`;
}

function downloadCsv(fileName: string, content: string) {
  if (typeof document === "undefined") return;
  const blob = new Blob([`\uFEFF${content}`], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export interface DataTableProps {
  columns: TableColumn[];
  rows: TableRow[];
  title?: string;
  subtitle?: string;
  searchable?: boolean;
  exportCsv?: boolean;
  defaultSort?: { key: string; dir?: "asc" | "desc" };
}

export function DataTable({
  columns,
  rows,
  title,
  subtitle,
  searchable,
  exportCsv,
  defaultSort,
}: DataTableProps) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" } | null>(() => {
    if (!defaultSort) return null;
    if (!columns.some((column) => column.key === defaultSort.key)) return null;
    return { key: defaultSort.key, dir: defaultSort.dir === "desc" ? "desc" : "asc" };
  });
  const [copyState, setCopyState] = useState<"idle" | "done" | "fail">("idle");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const showSearch = Boolean(searchable) || rows.length > 6;
  const normalizedQuery = query.trim().toLowerCase();

  const visible = useMemo(() => {
    const searched = normalizedQuery
      ? rows.filter((row) =>
          columns.some((column) => {
            const raw = row[column.key];
            const haystack = `${raw === null || raw === undefined ? "" : String(raw)} ${formatCellValue(
              raw,
              column.format,
            )}`.toLowerCase();
            return haystack.includes(normalizedQuery);
          }),
        )
      : rows;
    return sort ? sortTableRows(searched, sort.key, sort.dir) : searched;
  }, [rows, columns, normalizedQuery, sort]);

  const toggleSort = (key: string) => {
    setSort((current) => {
      if (current?.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
      return { key, dir: "asc" };
    });
  };

  const handleCopy = async () => {
    const ok = await copyText(toCsv(columns, visible));
    setCopyState(ok ? "done" : "fail");
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyState("idle"), 1600);
  };

  const handleDownload = () => {
    downloadCsv(csvFileName(title), toCsv(columns, visible));
  };

  const actions = (
    <>
      <button
        type="button"
        className="gb-icon-btn"
        onClick={handleCopy}
        aria-label="Copy table as CSV"
        title="Copy CSV"
      >
        {copyState === "done" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
      {exportCsv ? (
        <button
          type="button"
          className="gb-icon-btn"
          onClick={handleDownload}
          aria-label="Download table as CSV"
          title="Download CSV"
        >
          <Download size={13} aria-hidden="true" />
        </button>
      ) : null}
      <span className="gb-sr-only" role="status">
        {copyState === "done" ? "Table copied to clipboard" : ""}
        {copyState === "fail" ? "Copy failed" : ""}
      </span>
    </>
  );

  const rowCountText =
    visible.length === rows.length
      ? `${rows.length} ${rows.length === 1 ? "row" : "rows"}`
      : `${visible.length} of ${rows.length} rows`;

  return (
    <section className="gb-card gb-table-card" aria-label={title ?? "Data table"}>
      <BlockHeader title={title} subtitle={subtitle} action={actions} />
      {showSearch ? (
        <div className="gb-search">
          <Search size={12} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter rows…"
            aria-label={title ? `Filter ${title}` : "Filter rows"}
            spellCheck={false}
          />
        </div>
      ) : null}
      <div className="gb-table-scroll">
        <table className="gb-table">
          {title ? <caption className="gb-sr-only">{title}</caption> : null}
          <thead>
            <tr>
              {columns.map((column) => {
                const active = sort?.key === column.key;
                const align = column.align ?? (isNumericFormat(column.format) ? "right" : "left");
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={active ? (sort?.dir === "asc" ? "ascending" : "descending") : "none"}
                    className={classNames("gb-th", align === "right" && "gb-align-right")}
                  >
                    <button
                      type="button"
                      className={classNames("gb-sort", active && "is-active")}
                      onClick={() => toggleSort(column.key)}
                      title={`Sort by ${column.label}`}
                    >
                      <span className="gb-sort-label">{column.label}</span>
                      <span className="gb-sort-icon" aria-hidden="true">
                        {active && sort?.dir === "asc" ? (
                          <ChevronUp size={12} />
                        ) : (
                          <ChevronDown size={12} />
                        )}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td className="gb-td gb-empty-cell" colSpan={columns.length}>
                  {normalizedQuery ? `No rows match “${query.trim()}”.` : "No rows."}
                </td>
              </tr>
            ) : (
              visible.map((row, rowIndex) => (
                <tr key={`gb-row-${rowIndex}`}>
                  {columns.map((column) => {
                    const align = column.align ?? (isNumericFormat(column.format) ? "right" : "left");
                    const numeric = isNumericFormat(column.format) || typeof row[column.key] === "number";
                    const text = formatCellValue(row[column.key], column.format);
                    return (
                      <td
                        key={column.key}
                        className={classNames(
                          "gb-td",
                          align === "right" && "gb-align-right",
                          numeric && "tabular-nums",
                        )}
                      >
                        {column.format === "badge" ? (
                          <span className="gb-badge" data-tone={badgeTone(row[column.key])}>
                            {text}
                          </span>
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <footer className="gb-foot">
        <span>{rowCountText}</span>
        {exportCsv ? <span className="gb-foot-hint">CSV export follows the visible rows</span> : null}
      </footer>
    </section>
  );
}

function parseChartTotal(items: ChartItem[]): number {
  return items.reduce((sum, item) => sum + Math.max(0, item.value), 0);
}

function chartShare(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((Math.max(0, value) / total) * 100);
}

function ChartValue({ item }: { item: ChartItem }) {
  return (
    <span className="gb-bar-value tabular-nums">
      {formatCellValue(item.value, "number")}
      {item.unit ? <span className="gb-unit">{item.unit}</span> : null}
    </span>
  );
}

function ChartBlock({ spec }: { spec: ChartBlockSpec }) {
  const variant: ChartVariant = spec.variant ?? "bar";
  const total = parseChartTotal(spec.items);
  const max = Math.max(
    spec.maxValue ?? 0,
    ...spec.items.map((item) => Math.max(0, item.value)),
    0,
  );

  const body =
    variant === "metric" ? (
      <div className="gb-metrics">
        {spec.items.map((item, index) => {
          const tone = item.tone ?? "default";
          const share = chartShare(item.value, total);
          return (
            <div className="gb-metric" key={`${item.label}-${index}`} data-tone={tone}>
              <span className="gb-metric-label">{item.label}</span>
              <span className="gb-metric-value tabular-nums">
                {formatCellValue(item.value, "number")}
                {item.unit ? <span className="gb-unit">{item.unit}</span> : null}
              </span>
              <span className="gb-metric-meta">
                {item.hint ?? (spec.items.length > 1 ? `${share}% of total` : "")}
              </span>
            </div>
          );
        })}
      </div>
    ) : variant === "breakdown" ? (
      <div className="gb-chart-body">
        <div className="gb-stack" aria-hidden="true">
          {spec.items.map((item, index) => {
            const share = chartShare(item.value, total);
            if (share <= 0) return null;
            return (
              <span
                key={`${item.label}-seg-${index}`}
                className="gb-stack-seg"
                data-tone={item.tone ?? "default"}
                style={{ width: `${share}%` }}
              />
            );
          })}
        </div>
        <ul className="gb-legend">
          {spec.items.map((item, index) => (
            <li className="gb-legend-row" key={`${item.label}-${index}`}>
              <span className="gb-dot" data-tone={item.tone ?? "default"} aria-hidden="true" />
              <span className="gb-legend-label">
                {item.label}
                {item.hint ? <span className="gb-legend-hint">{item.hint}</span> : null}
              </span>
              <span className="gb-legend-meta tabular-nums">
                <ChartValue item={item} />
                <span className="gb-share">{chartShare(item.value, total)}%</span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    ) : (
      <div className="gb-chart-body">
        <ul className="gb-bars">
          {spec.items.map((item, index) => {
            const share = chartShare(item.value, total);
            const width = max > 0 ? Math.min(100, Math.max(item.value > 0 ? 2 : 0, (item.value / max) * 100)) : 0;
            return (
              <li className="gb-bar-row" key={`${item.label}-${index}`}>
                <div className="gb-bar-head">
                  <span className="gb-bar-label" title={item.hint ?? item.label}>
                    {item.label}
                  </span>
                  <span className="gb-bar-meta">
                    <ChartValue item={item} />
                    <span className="gb-share">{share}%</span>
                  </span>
                </div>
                <div
                  className="gb-bar-track"
                  role="progressbar"
                  aria-label={`${item.label} relative size`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(width)}
                >
                  <span
                    className="gb-bar-fill"
                    data-tone={item.tone ?? "default"}
                    style={{ width: `${width}%` }}
                  />
                </div>
                {item.hint ? <p className="gb-bar-hint">{item.hint}</p> : null}
              </li>
            );
          })}
        </ul>
      </div>
    );

  return (
    <section className="gb-card gb-chart-card" aria-label={spec.title ?? "Chart"}>
      <BlockHeader
        title={spec.title}
        subtitle={spec.subtitle}
        action={<BarChart3 size={13} className="gb-head-glyph" aria-hidden="true" />}
      />
      {body}
      {spec.summary ? <p className="gb-summary">{spec.summary}</p> : null}
    </section>
  );
}

function initialFormValues(fields: FormFieldSpec[]): FormValues {
  const values: FormValues = {};
  for (const field of fields) {
    if (field.type === "checkbox") {
      values[field.name] = field.defaultValue === true || field.defaultValue === "true";
      continue;
    }
    values[field.name] =
      field.defaultValue !== undefined && field.defaultValue !== false ? field.defaultValue : "";
  }
  return values;
}

function validateForm(fields: FormFieldSpec[], values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (field.type === "checkbox") {
      if (field.required && value !== true) errors[field.name] = "Please confirm this field.";
      continue;
    }
    const text = String(value ?? "").trim();
    if (!text) {
      if (field.required) errors[field.name] = "This field is required.";
      continue;
    }
    if (field.type === "number" && !Number.isFinite(Number(text))) {
      errors[field.name] = "Enter a valid number.";
    }
  }
  return errors;
}

function normalizeFormValues(fields: FormFieldSpec[], values: FormValues): FormValues {
  const normalized: FormValues = {};
  for (const field of fields) {
    const value = values[field.name];
    if (field.type === "checkbox") {
      normalized[field.name] = value === true;
      continue;
    }
    if (field.type === "number") {
      const text = String(value ?? "").trim();
      normalized[field.name] = text === "" ? "" : Number(text);
      continue;
    }
    normalized[field.name] = String(value ?? "").trim();
  }
  return normalized;
}

function submissionDisplay(field: FormFieldSpec, value: FormValues[string] | undefined): string {
  if (field.type === "checkbox") return value === true ? "Yes" : "No";
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "number") return formatCellValue(value, "number");
  if (field.type === "select") {
    const option = field.options?.find((entry) => entry.value === value);
    return option?.label ?? String(value);
  }
  return String(value);
}

function FormBlock({
  spec,
  onSubmitAction,
}: {
  spec: FormBlockSpec;
  onSubmitAction?: GenerativeBlockProps["onSubmitAction"];
}) {
  const baseId = useId();
  const [values, setValues] = useState<FormValues>(() => initialFormValues(spec.fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<"idle" | "submitting" | "submitted">("idle");
  const [submitted, setSubmitted] = useState<FormSubmission | null>(null);
  const [formError, setFormError] = useState("");
  const doneRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (status === "submitted") doneRef.current?.focus();
  }, [status]);

  const fieldId = (name: string) => `${baseId}-${name.replace(/[^A-Za-z0-9_-]/g, "-")}`;

  const setValue = (name: string, value: string | number | boolean) => {
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => {
      if (!current[name]) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status === "submitting") return;
    const nextErrors = validateForm(spec.fields, values);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      const firstInvalid = spec.fields.find((field) => nextErrors[field.name]);
      if (firstInvalid && typeof document !== "undefined") {
        document.getElementById(fieldId(firstInvalid.name))?.focus();
      }
      return;
    }

    const normalized = normalizeFormValues(spec.fields, values);
    const submission: FormSubmission = {
      blockId: spec.id,
      title: spec.title,
      values: normalized,
      summaryText: formatFormSubmissionText(spec.title, spec.fields, normalized),
    };

    setFormError("");
    if (onSubmitAction) {
      setStatus("submitting");
      try {
        await onSubmitAction(submission);
      } catch {
        setStatus("idle");
        setFormError("Could not submit. Please try again.");
        return;
      }
    }
    setSubmitted(submission);
    setStatus("submitted");
  };

  const handleReset = () => {
    setValues(initialFormValues(spec.fields));
    setErrors({});
    setFormError("");
    setSubmitted(null);
    setStatus("idle");
  };

  const heading = (
    <>
      <BlockHeader title={spec.title} subtitle={spec.description} />
    </>
  );

  if (status === "submitted" && submitted) {
    const entries = spec.fields
      .map((field) => ({ field, value: submitted.values[field.name] }))
      .filter(({ field, value }) =>
        field.type === "checkbox" ? value === true : submissionValueText(value as FormValues[string]) !== "",
      );

    return (
      <section className="gb-card gb-form-card" aria-label={spec.title}>
        {heading}
        <div className="gb-done" ref={doneRef} tabIndex={-1} role="status" aria-live="polite">
          <div className="gb-done-head">
            <span className="gb-done-icon" aria-hidden="true">
              <Check size={12} />
            </span>
            <h4 className="gb-done-title">Submitted</h4>
          </div>
          <dl className="gb-dl">
            {entries.map(({ field, value }) => (
              <div className="gb-dl-row" key={field.name}>
                <dt>{field.label}</dt>
                <dd>{submissionDisplay(field, value)}</dd>
              </div>
            ))}
          </dl>
          <div className="gb-form-actions">
            <button type="button" className="gb-btn gb-btn-ghost" onClick={handleReset}>
              <RotateCcw size={12} aria-hidden="true" />
              Submit another
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="gb-card gb-form-card" aria-label={spec.title}>
      {heading}
      <form className="gb-form" onSubmit={handleSubmit} noValidate>
        {spec.fields.map((field) => {
          const id = fieldId(field.name);
          const errorId = `${id}-error`;
          const error = errors[field.name];
          const value = values[field.name];
          const common = {
            id,
            name: field.name,
            "aria-invalid": error ? true : undefined,
            "aria-describedby": error ? errorId : undefined,
            "aria-required": field.required ? true : undefined,
            disabled: status === "submitting",
          };
          return (
            <div className="gb-field" key={field.name}>
              {field.type === "checkbox" ? (
                <label className="gb-check" htmlFor={id}>
                  <input
                    {...common}
                    type="checkbox"
                    checked={value === true}
                    onChange={(event) => setValue(field.name, event.target.checked)}
                  />
                  <span>
                    {field.label}
                    {field.required ? (
                      <span className="gb-req" aria-hidden="true">
                        *
                      </span>
                    ) : null}
                  </span>
                </label>
              ) : (
                <>
                  <label className="gb-label" htmlFor={id}>
                    {field.label}
                    {field.required ? (
                      <span className="gb-req" aria-hidden="true">
                        *
                      </span>
                    ) : null}
                  </label>
                  {field.type === "textarea" ? (
                    <textarea
                      {...common}
                      className="gb-input gb-textarea"
                      rows={3}
                      placeholder={field.placeholder}
                      value={String(value ?? "")}
                      onChange={(event) => setValue(field.name, event.target.value)}
                    />
                  ) : field.type === "select" ? (
                    <CustomSelect
                      ariaLabel={field.label}
                      value={String(value ?? "")}
                      placeholder={field.placeholder ?? "Select…"}
                      options={[
                        { value: "", label: field.placeholder ?? "Select…" },
                        ...(field.options ?? []).map((option) => ({
                          value: option.value,
                          label: option.label,
                        })),
                      ]}
                      onChange={(val) => setValue(field.name, val)}
                    />
                  ) : (
                    <input
                      {...common}
                      className="gb-input"
                      type={field.type === "number" ? "number" : "text"}
                      inputMode={field.type === "number" ? "decimal" : undefined}
                      step={field.type === "number" ? "any" : undefined}
                      placeholder={field.placeholder}
                      value={String(value ?? "")}
                      onChange={(event) => setValue(field.name, event.target.value)}
                    />
                  )}
                </>
              )}
              {error ? (
                <p className="gb-field-error" id={errorId}>
                  <CircleAlert size={11} aria-hidden="true" />
                  {error}
                </p>
              ) : null}
            </div>
          );
        })}

        {formError ? (
          <p className="gb-form-error" role="alert">
            <CircleAlert size={12} aria-hidden="true" />
            {formError}
          </p>
        ) : null}

        <div className="gb-form-actions">
          <button type="submit" className="gb-btn gb-btn-primary" disabled={status === "submitting"}>
            <Send size={12} aria-hidden="true" />
            {status === "submitting" ? "Sending…" : (spec.submitLabel ?? "Submit")}
          </button>
          <span className="gb-form-note">
            {spec.fields.some((field) => field.required) ? "* required" : ""}
          </span>
        </div>
      </form>
    </section>
  );
}

export interface GenerativeBlockProps {
  spec: GenerativeBlockSpec;
  onSubmitAction?: (
    submission: FormSubmission,
  ) => void | Promise<void>;
}

export function GenerativeBlock({ spec, onSubmitAction }: GenerativeBlockProps) {
  switch (spec.kind) {
    case "table":
      return (
        <DataTable
          columns={spec.columns}
          rows={spec.rows}
          title={spec.title}
          subtitle={spec.subtitle}
          searchable={spec.searchable}
          exportCsv={spec.exportCsv}
          defaultSort={spec.defaultSort}
        />
      );
    case "chart":
      return <ChartBlock spec={spec} />;
    case "form":
      return <FormBlock spec={spec} onSubmitAction={onSubmitAction} />;
    default:
      return null;
  }
}

/** Small affordance for Markdown fences that are still streaming in. */
export function GenerativeBlockFallback({ label = "Generative UI" }: { label?: string }) {
  return (
    <section className="gb-card gb-fallback" aria-hidden="true">
      <Table2 size={13} className="gb-head-glyph" />
      <span>{label}</span>
    </section>
  );
}
