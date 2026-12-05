import { describe, expect, test } from "bun:test";
import {
  formatCellValue,
  formatFormSubmissionText,
  parseGenerativeBlock,
  sortTableRows,
  toCsv,
  type ChartBlockSpec,
  type FormBlockSpec,
  type TableBlockSpec,
  type TableColumn,
  type TableRow,
} from "./GenerativeBlocks";

const COLUMNS: TableColumn[] = [
  { key: "name", label: "Name" },
  { key: "seats", label: "Seats", align: "right", format: "number" },
  { key: "mrr", label: "MRR", align: "right", format: "currency" },
  { key: "growth", label: "Growth", align: "right", format: "percent" },
  { key: "status", label: "Status", format: "badge" },
];

const ROWS: TableRow[] = [
  { name: "Acme", seats: 42, mrr: 4200, growth: 12.5, status: "active" },
  { name: "Globex", seats: 7, mrr: 700, growth: -3, status: "at risk" },
  { name: "Initech", seats: null, mrr: null, growth: null, status: "pending" },
  { name: "Umbrella", seats: 130, mrr: 13000, growth: 28, status: "active" },
];

function tablePayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "table",
    title: "Accounts",
    columns: COLUMNS,
    rows: ROWS,
    ...overrides,
  });
}

function asTable(spec: ReturnType<typeof parseGenerativeBlock>): TableBlockSpec {
  if (!spec || spec.kind !== "table") throw new Error("expected a table spec");
  return spec;
}

function asChart(spec: ReturnType<typeof parseGenerativeBlock>): ChartBlockSpec {
  if (!spec || spec.kind !== "chart") throw new Error("expected a chart spec");
  return spec;
}

function asForm(spec: ReturnType<typeof parseGenerativeBlock>): FormBlockSpec {
  if (!spec || spec.kind !== "form") throw new Error("expected a form spec");
  return spec;
}

describe("parseGenerativeBlock · table", () => {
  test("parses a full table payload and preserves column metadata", () => {
    const spec = asTable(
      parseGenerativeBlock(
        tablePayload({
          id: "accounts-table",
          subtitle: "Last 30 days",
          searchable: true,
          exportCsv: true,
          defaultSort: { key: "mrr", dir: "desc" },
        }),
      ),
    );

    expect(spec.kind).toBe("table");
    expect(spec.id).toBe("accounts-table");
    expect(spec.title).toBe("Accounts");
    expect(spec.subtitle).toBe("Last 30 days");
    expect(spec.searchable).toBe(true);
    expect(spec.exportCsv).toBe(true);
    expect(spec.defaultSort).toEqual({ key: "mrr", dir: "desc" });
    expect(spec.columns).toHaveLength(5);
    expect(spec.columns[2]).toEqual({ key: "mrr", label: "MRR", align: "right", format: "currency" });
    expect(spec.rows).toHaveLength(4);
    expect(spec.rows[0]).toEqual({ name: "Acme", seats: 42, mrr: 4200, growth: 12.5, status: "active" });
  });

  test("accepts a payload wrapped in a ```chorux-ui fence", () => {
    const spec = asTable(parseGenerativeBlock("```chorux-ui\n" + tablePayload() + "\n```"));
    expect(spec.rows).toHaveLength(4);
  });

  test("drops unknown keys, coerces stray values to null and ignores invalid metadata", () => {
    const spec = asTable(
      parseGenerativeBlock(
        tablePayload({
          searchable: "yes",
          exportCsv: 1,
          columns: [{ key: "name", label: "Name" }, { key: "score", label: "Score", format: "sparkline" }],
          rows: [{ name: "A", score: { nested: true }, extra: "ignored" }, { name: "B", score: 3 }],
          defaultSort: { key: "missing", dir: "desc" },
        }),
      ),
    );

    expect(spec.searchable).toBeUndefined();
    expect(spec.exportCsv).toBeUndefined();
    expect(spec.defaultSort).toBeUndefined();
    expect(spec.columns[1].format).toBeUndefined();
    expect(spec.rows[0]).toEqual({ name: "A", score: null });
    expect(spec.rows[1]).toEqual({ name: "B", score: 3 });
  });

  test("keeps rows with only empty cells out but keeps partially filled rows", () => {
    const spec = asTable(
      parseGenerativeBlock(
        tablePayload({
          columns: [{ key: "a", label: "A" }, { key: "b", label: "B" }],
          rows: [{ a: "", b: null }, { a: "", b: 2 }, {}],
        }),
      ),
    );
    expect(spec.rows).toEqual([{ a: "", b: 2 }]);
  });

  test("rejects missing or empty required arrays", () => {
    expect(parseGenerativeBlock(JSON.stringify({ kind: "table", rows: ROWS }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "table", columns: COLUMNS }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "table", columns: [], rows: ROWS }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "table", columns: COLUMNS, rows: [] }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "table", columns: "nope", rows: ROWS }))).toBeNull();
  });

  test("drops duplicate and malformed column definitions", () => {
    const spec = asTable(
      parseGenerativeBlock(
        tablePayload({
          columns: [
            { key: "name", label: "Name" },
            { key: "name", label: "Duplicate" },
            { label: "No key" },
            "string-entry",
            { key: "  ", label: "Blank" },
            { key: "seats", label: "" },
          ],
          rows: [{ name: "Acme", seats: 3 }],
        }),
      ),
    );

    expect(spec.columns).toEqual([
      { key: "name", label: "Name" },
      { key: "seats", label: "seats" },
    ]);
  });
});

describe("parseGenerativeBlock · chart", () => {
  const items = [
    { label: "Direct", value: 4200, unit: "USD", tone: "accent" },
    { label: "Partner", value: "1200" },
    { label: "Organic", value: 700, hint: "steady" },
  ];

  test("parses bars, coercion and defaults", () => {
    const spec = asChart(
      parseGenerativeBlock(
        JSON.stringify({
          kind: "chart",
          id: "rev",
          title: "Revenue mix",
          subtitle: "Q3",
          items,
          summary: "Partner is the fastest growing channel.",
          maxValue: 5000,
        }),
      ),
    );

    expect(spec.variant).toBe("bar");
    expect(spec.items).toEqual([
      { label: "Direct", value: 4200, unit: "USD", tone: "accent" },
      { label: "Partner", value: 1200 },
      { label: "Organic", value: 700, hint: "steady" },
    ]);
    expect(spec.summary).toContain("fastest growing");
    expect(spec.maxValue).toBe(5000);
  });

  test("supports breakdown and metric variants", () => {
    const breakdown = asChart(
      parseGenerativeBlock(JSON.stringify({ kind: "chart", variant: "breakdown", items })),
    );
    const metric = asChart(parseGenerativeBlock(JSON.stringify({ kind: "chart", variant: "metric", items })));
    expect(breakdown.variant).toBe("breakdown");
    expect(metric.variant).toBe("metric");
  });

  test("falls back to bar for unknown variants and ignores bad maxValue", () => {
    const spec = asChart(
      parseGenerativeBlock(
        JSON.stringify({ kind: "chart", variant: "sankey", maxValue: -5, items }),
      ),
    );
    expect(spec.variant).toBe("bar");
    expect(spec.maxValue).toBeUndefined();
  });

  test("skips malformed items and rejects an empty item list", () => {
    const spec = asChart(
      parseGenerativeBlock(
        JSON.stringify({
          kind: "chart",
          items: [{ label: "Bad", value: "n/a" }, { value: 2 }, { label: "Good", value: 0, tone: "neon" }],
        }),
      ),
    );
    expect(spec.items).toEqual([{ label: "Good", value: 0 }]);

    expect(parseGenerativeBlock(JSON.stringify({ kind: "chart", items: [] }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "chart" }))).toBeNull();
  });
});

describe("parseGenerativeBlock · form", () => {
  const fields = [
    { name: "email", label: "Work email", type: "text", required: true, placeholder: "you@company.com" },
    { name: "seats", label: "Seats", type: "number", defaultValue: 5 },
    { name: "plan", label: "Plan", type: "select", options: ["Starter", { label: "Scale", value: "scale" }] },
    { name: "notes", label: "Notes", type: "textarea" },
    { name: "terms", label: "I agree to the terms", type: "checkbox", required: true, defaultValue: true },
  ];

  test("parses fields, options and defaults", () => {
    const spec = asForm(
      parseGenerativeBlock(
        JSON.stringify({
          kind: "form",
          id: "lead-form",
          title: "Request a demo",
          description: "We reply within a day.",
          submitLabel: "Send request",
          fields,
        }),
      ),
    );

    expect(spec.id).toBe("lead-form");
    expect(spec.title).toBe("Request a demo");
    expect(spec.description).toBe("We reply within a day.");
    expect(spec.submitLabel).toBe("Send request");
    expect(spec.fields).toHaveLength(5);
    expect(spec.fields[0]).toEqual({
      name: "email",
      label: "Work email",
      type: "text",
      required: true,
      placeholder: "you@company.com",
    });
    expect(spec.fields[2].options).toEqual([
      { label: "Starter", value: "Starter" },
      { label: "Scale", value: "scale" },
    ]);
    expect(spec.fields[4].defaultValue).toBe(true);
  });

  test("defaults unknown field types to text and drops selects without options", () => {
    const spec = asForm(
      parseGenerativeBlock(
        JSON.stringify({
          kind: "form",
          title: "T",
          fields: [{ name: "x", label: "X", type: "date" }, { name: "y", label: "Y", type: "select" }],
        }),
      ),
    );
    expect(spec.fields).toEqual([{ name: "x", label: "X", type: "text" }]);
  });

  test("rejects forms without a title or fields", () => {
    expect(parseGenerativeBlock(JSON.stringify({ kind: "form", fields }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "form", title: "  ", fields }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "form", title: "Empty", fields: [] }))).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "form", title: "Bad", fields: [{ label: "No name" }] }))).toBeNull();
  });
});

describe("parseGenerativeBlock · malformed input", () => {
  test("never throws and returns null for junk", () => {
    const samples = [
      "",
      "   ",
      "```chorux-ui\n```",
      "not json",
      "{",
      "[1,2,3]",
      "null",
      '"table"',
      "{}",
      JSON.stringify({ kind: "unknown", columns: COLUMNS, rows: ROWS }),
      JSON.stringify({ kind: "table", columns: COLUMNS, rows: ROWS, title: null }),
    ];

    for (const sample of samples) {
      expect(() => parseGenerativeBlock(sample)).not.toThrow();
    }

    expect(parseGenerativeBlock("")).toBeNull();
    expect(parseGenerativeBlock("   ")).toBeNull();
    expect(parseGenerativeBlock("```chorux-ui\n```")).toBeNull();
    expect(parseGenerativeBlock("not json")).toBeNull();
    expect(parseGenerativeBlock("{")).toBeNull();
    expect(parseGenerativeBlock("[1,2,3]")).toBeNull();
    expect(parseGenerativeBlock("null")).toBeNull();
    expect(parseGenerativeBlock('"table"')).toBeNull();
    expect(parseGenerativeBlock("{}")).toBeNull();
    expect(parseGenerativeBlock(JSON.stringify({ kind: "unknown", columns: COLUMNS, rows: ROWS }))).toBeNull();
    // `title: null` is optional, not fatal.
    expect(asTable(parseGenerativeBlock(JSON.stringify({ kind: "table", columns: COLUMNS, rows: ROWS, title: null }))).title)
      .toBeUndefined();
  });

  test("returns null for truncated streaming JSON", () => {
    const full = tablePayload({ searchable: true });
    const truncated = full.slice(0, Math.floor(full.length * 0.7));
    expect(parseGenerativeBlock(truncated)).toBeNull();

    const chart = JSON.stringify({ kind: "chart", title: "Half", items: [{ label: "A", value: 1 }] });
    expect(parseGenerativeBlock(chart.slice(0, chart.length - 12))).toBeNull();

    const form = JSON.stringify({ kind: "form", title: "Half", fields: [{ name: "a", label: "A" }] });
    expect(parseGenerativeBlock(form.slice(0, form.length - 4))).toBeNull();
  });

  test("tolerates an unterminated fence while streaming", () => {
    const spec = asTable(parseGenerativeBlock("```chorux-ui\n" + tablePayload()));
    expect(spec.rows).toHaveLength(4);
  });
});

describe("sortTableRows", () => {
  test("sorts numerically in both directions and pins nulls to the bottom", () => {
    const asc = sortTableRows(ROWS, "seats", "asc");
    expect(asc.map((row) => row.name)).toEqual(["Globex", "Acme", "Umbrella", "Initech"]);

    const desc = sortTableRows(ROWS, "seats", "desc");
    expect(desc.map((row) => row.name)).toEqual(["Umbrella", "Acme", "Globex", "Initech"]);
  });

  test("defaults to ascending", () => {
    expect(sortTableRows(ROWS, "mrr").map((row) => row.name)).toEqual([
      "Globex",
      "Acme",
      "Umbrella",
      "Initech",
    ]);
  });

  test("sorts strings case-insensitively with numeric awareness", () => {
    const rows: TableRow[] = [
      { name: "beta" },
      { name: "Alpha" },
      { name: "item 10" },
      { name: "item 2" },
      { name: null },
    ];
    expect(sortTableRows(rows, "name").map((row) => row.name)).toEqual([
      "Alpha",
      "beta",
      "item 2",
      "item 10",
      null,
    ]);
    expect(sortTableRows(rows, "name", "desc").map((row) => row.name)).toEqual([
      "item 10",
      "item 2",
      "beta",
      "Alpha",
      null,
    ]);
  });

  test("compares numeric-looking strings as numbers", () => {
    const rows: TableRow[] = [{ v: "9" }, { v: "10" }, { v: "1,200" }, { v: "" }];
    expect(sortTableRows(rows, "v").map((row) => row.v)).toEqual(["9", "10", "1,200", ""]);
  });

  test("is non-mutating and stable for equal values", () => {
    const rows: TableRow[] = [
      { name: "b", tag: "x" },
      { name: "a", tag: "y" },
      { name: "c", tag: "x" },
    ];
    const before = rows.map((row) => row.name);
    const sorted = sortTableRows(rows, "tag");
    expect(rows.map((row) => row.name)).toEqual(before);
    expect(sorted.map((row) => row.name)).toEqual(["b", "c", "a"]);
  });

  test("returns an empty array for empty input and handles unknown keys", () => {
    expect(sortTableRows([], "x")).toEqual([]);
    expect(sortTableRows(ROWS, "missing")).toHaveLength(ROWS.length);
  });
});

describe("formatCellValue", () => {
  test("formats text, number, currency and percent", () => {
    expect(formatCellValue("Acme")).toBe("Acme");
    expect(formatCellValue(1234.5, "number")).toBe("1,234.5");
    expect(formatCellValue(4200, "currency")).toBe("$4,200.00");
    expect(formatCellValue(12.5, "percent")).toBe("12.5%");
    expect(formatCellValue(1000, "percent")).toBe("1,000%");
  });

  test("coerces numeric strings for numeric formats", () => {
    expect(formatCellValue("$1,200", "currency")).toBe("$1,200.00");
    expect(formatCellValue("42%", "percent")).toBe("42%");
    expect(formatCellValue("7.5", "number")).toBe("7.5");
    expect(formatCellValue("n/a", "number")).toBe("n/a");
  });

  test("renders booleans and empty values", () => {
    expect(formatCellValue(true)).toBe("Yes");
    expect(formatCellValue(false, "badge")).toBe("No");
    expect(formatCellValue(null)).toBe("—");
    expect(formatCellValue(undefined, "currency")).toBe("—");
    expect(formatCellValue("   ")).toBe("—");
    expect(formatCellValue(Number.POSITIVE_INFINITY, "number")).toBe("—");
  });
});

describe("toCsv", () => {
  const columns: TableColumn[] = [
    { key: "name", label: "Name" },
    { key: "note", label: "Note" },
    { key: "total", label: "Total", format: "number" },
  ];

  test("emits a header row and unquoted numeric cells", () => {
    const csv = toCsv(columns, [{ name: "Acme", note: "ok", total: 1200 }]);
    expect(csv).toBe("Name,Note,Total\r\nAcme,ok,1200");
  });

  test("quotes commas, quotes and newlines", () => {
    const csv = toCsv(columns, [
      { name: "Acme, Inc", note: 'He said "hi"', total: 1 },
      { name: "Multi", note: "line1\nline2", total: 2 },
    ]);
    const lines = csv.split("\r\n");
    expect(lines[1]).toBe(`"Acme, Inc","He said ""hi""",1`);
    expect(lines[2]).toBe(`Multi,"line1\nline2",2`);
  });

  test("neutralises CSV formula injection in text cells only", () => {
    const csv = toCsv(columns, [
      { name: "=SUM(A1:A2)", note: "+1", total: -42 },
      { name: "@cmd", note: "-payload", total: 7 },
    ]);
    const lines = csv.split("\r\n");
    expect(lines[1]).toBe("'=SUM(A1:A2),'+1,-42");
    expect(lines[2]).toBe("'@cmd,'-payload,7");
  });

  test("quotes formula cells that also contain separators", () => {
    const csv = toCsv([{ key: "v", label: "V" }], [{ v: '=HYPERLINK("x","y"),z' }]);
    expect(csv.split("\r\n")[1]).toBe(`"'=HYPERLINK(""x"",""y""),z"`);
  });

  test("escapes headers, empty cells and booleans", () => {
    const csv = toCsv(
      [
        { key: "a", label: "A, B" },
        { key: "b", label: "Flag" },
        { key: "c", label: "Empty" },
      ],
      [{ a: null, b: true, c: null }],
    );
    expect(csv).toBe('"A, B",Flag,Empty\r\n,true,');
  });

  test("produces a header-only file for no rows", () => {
    expect(toCsv(columns, [])).toBe("Name,Note,Total");
  });
});

describe("formatFormSubmissionText", () => {
  const fields = [
    { name: "email", label: "Work email", type: "text" as const, required: true },
    { name: "seats", label: "Seats", type: "number" as const },
    { name: "terms", label: "Accepted terms", type: "checkbox" as const },
    { name: "notes", label: "Notes", type: "textarea" as const },
    { name: "plan", label: "Plan", type: "select" as const },
  ];

  test("builds a compact markdown summary, skipping empty and unchecked fields", () => {
    const text = formatFormSubmissionText("Request a demo", fields, {
      email: "  ceo@acme.com ",
      seats: 1200,
      terms: true,
      notes: "",
      plan: "scale",
    });
    expect(text).toBe(
      ["**Request a demo**", "- Work email: ceo@acme.com", "- Seats: 1,200", "- Accepted terms: Yes", "- Plan: scale"].join(
        "\n",
      ),
    );
  });

  test("omits unchecked checkboxes but labels checked ones", () => {
    const text = formatFormSubmissionText("Feedback", fields, { email: "a@b.co", terms: false });
    expect(text).toBe("**Feedback**\n- Work email: a@b.co");
  });

  test("handles an empty submission and missing title", () => {
    expect(formatFormSubmissionText("Form", fields, {})).toBe("**Form**");
    expect(formatFormSubmissionText("   ", fields, {})).toBe("**Form**");
  });

  test("keeps multiline textarea content intact", () => {
    const text = formatFormSubmissionText("Notes form", fields, {
      notes: "line one\nline two",
    });
    expect(text).toBe("**Notes form**\n- Notes: line one\nline two");
  });
});
