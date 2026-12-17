import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContextBrief } from "../src/context-brief";

const roots: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "chorux-brief-"));
  roots.push(dir);
  mkdirSync(join(dir, "packages/billing/src"), { recursive: true });
  mkdirSync(join(dir, "packages/billing/test"), { recursive: true });
  mkdirSync(join(dir, "packages/unrelated/src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tmp-ws", scripts: { test: "bun test" } }));
  writeFileSync(join(dir, "bun.lock"), "");
  writeFileSync(
    join(dir, "packages/billing/src/invoice.ts"),
    [
      'import { formatMoney } from "./currency";',
      "",
      "export interface InvoiceLine { amount: number }",
      "export function computeInvoiceTotal(lines: InvoiceLine[]): number {",
      "  return lines.reduce((sum, l) => sum + l.amount, 0);",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "packages/billing/src/currency.ts"),
    "export function formatMoney(n: number): string { return `$${n.toFixed(2)}`; }\n",
  );
  writeFileSync(
    join(dir, "packages/billing/test/invoice.test.ts"),
    'import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n',
  );
  writeFileSync(
    join(dir, "packages/unrelated/src/other.ts"),
    "export function unrelatedHelper(): string { return 'ignore'; }\n",
  );
  return dir;
}

afterEach(() => {
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("buildContextBrief", () => {
  test("pre-locates explicit focusFiles, focusSymbols, and affected test command", () => {
    const cwd = makeWorkspace();
    const res = buildContextBrief(cwd, {
      prompt: "Fix rounding bug in invoice calculation.",
      focusFiles: ["packages/billing/src/invoice.ts"],
      focusSymbols: ["computeInvoiceTotal"],
    });

    expect(res.files).toContain("packages/billing/src/invoice.ts");
    expect(res.files).not.toContain("packages/unrelated/src/other.ts");
    expect(res.symbols.some((s) => s.includes("computeInvoiceTotal"))).toBe(true);
    expect(res.suggestedTestCommand).toBe("bun test packages/billing/test/invoice.test.ts");
    expect(res.markdown).toContain("## Scoped Context Brief");
    expect(res.markdown).toContain("packages/billing/src/invoice.ts");
    expect(res.markdown).toContain("computeInvoiceTotal:4");
    expect(res.markdown).toContain("bun test packages/billing/test/invoice.test.ts");
  });

  test("extracts repo file paths and CamelCase identifiers directly from prompt", () => {
    const cwd = makeWorkspace();
    const res = buildContextBrief(cwd, {
      prompt: "Inspect packages/billing/src/invoice.ts and update `formatMoney` formatting.",
    });

    expect(res.files).toContain("packages/billing/src/invoice.ts");
    expect(res.files).toContain("packages/billing/src/currency.ts");
    expect(res.suggestedTestCommand).toBe("bun test packages/billing/test/invoice.test.ts");
    expect(res.markdown).toContain("formatMoney:1");
  });

  test("ignores workspace-escape paths safely and returns empty brief when nothing matches", () => {
    const cwd = makeWorkspace();
    const res = buildContextBrief(cwd, {
      prompt: "Answer a general architecture question with no files.",
      focusFiles: ["../../etc/passwd", "../outside.ts", "nonexistent/file.ts"],
    });

    expect(res.files).toEqual([]);
    expect(res.symbols).toEqual([]);
    expect(res.suggestedTestCommand).toBeNull();
    expect(res.markdown).toBe("");
  });
});
