import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchFiles } from "../src/file-search-client";

type MapMeta = { source: string; elapsedMs: number; files: Array<{ path: string; digest: string; symbols: Array<{ name: string; kind: string; line: number }> }> };

test("maps verified workspace paths and refreshes a same-size declaration", async () => {
  const folder = mkdtempSync(join(tmpdir(), "chorux-map-"));
  const outside = mkdtempSync(join(tmpdir(), "chorux-map-outside-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder });
    git("init", "-q");
    writeFileSync(join(outside, "private.ts"), "export const OutsideSymbol = 1;\n");
    symlinkSync(join(outside, "private.ts"), join(folder, "external.ts"));
    const source = join(folder, "main.ts");
    writeFileSync(source, "import { a } from './part';\nexport function Alpha() { return a }\n");
    git("add", "main.ts");
    const date = new Date("2026-01-01T00:00:00Z");
    utimesSync(source, date, date);
    const first = await searchFiles("map", { query: "alpha", limit: 10 }, folder, AbortSignal.timeout(2300));
    const initial = first.metadata as MapMeta;
    expect(first.isError).toBeUndefined();
    expect(initial.source).toBe("git paths + live files");
    expect(initial.files[0]?.symbols).toEqual([{ name: "Alpha", kind: "function", line: 2 }]);
    expect(first.content).toContain("imports ./part");
    expect(initial.elapsedMs).toBeLessThan(1350);

    writeFileSync(source, "import { a } from './part';\nexport function Bravo() { return a }\n");
    utimesSync(source, date, date);
    const second = await searchFiles("map", { query: "bravo", limit: 10 }, folder, AbortSignal.timeout(2300));
    const changed = second.metadata as MapMeta;
    expect(changed.files[0]?.symbols).toEqual([{ name: "Bravo", kind: "function", line: 2 }]);
    expect(changed.files[0]?.digest).not.toBe(initial.files[0]?.digest);

    const restricted = await searchFiles("map", { query: "OutsideSymbol", limit: 10 }, folder, AbortSignal.timeout(2300));
    expect((restricted.metadata as MapMeta).files).toEqual([]);
    expect((await searchFiles("map", { path: outside, limit: 10 }, folder, AbortSignal.timeout(2300))).isError).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}, 12_000);
