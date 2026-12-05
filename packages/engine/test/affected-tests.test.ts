import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAffectedTests } from "../src/affected-tests";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("affected tests mapper", () => {
  test("maps modified source files to matching test files and bun command", () => {
    root = mkdtempSync(join(tmpdir(), "chorux-affected-"));
    mkdirSync(join(root, "apps", "server", "src"), { recursive: true });
    mkdirSync(join(root, "apps", "server", "test"), { recursive: true });
    writeFileSync(join(root, "bun.lock"), "");
    writeFileSync(join(root, "apps", "server", "src", "updater.ts"), "export const x = 1;\n");
    writeFileSync(join(root, "apps", "server", "test", "updater.test.ts"), "test('x', () => {});\n");
    writeFileSync(join(root, "apps", "server", "src", "untested.ts"), "export const y = 2;\n");

    const report = findAffectedTests(root, ["apps/server/src/updater.ts", "apps/server/src/untested.ts"]);
    expect(report.runner).toBe("bun");
    expect(report.testFiles).toEqual(["apps/server/test/updater.test.ts"]);
    expect(report.suggestedCommand).toBe("bun test apps/server/test/updater.test.ts");
  });
});
