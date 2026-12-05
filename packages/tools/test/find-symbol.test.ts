import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSymbolResult, searchWorkspaceSymbols } from "../src/repo-map";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("workspace symbol search", () => {
  test("finds exported and local declarations across TypeScript, Python, and Rust", () => {
    root = mkdtempSync(join(tmpdir(), "chorux-symbols-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "updater.ts"),
      `export class AppUpdater {\n  checkNow() {}\n}\nfunction localHelper() {}\n`,
    );
    writeFileSync(
      join(root, "src", "worker.py"),
      `async def process_queue():\n    pass\nclass QueueRunner:\n    pass\n`,
    );
    writeFileSync(
      join(root, "src", "main.rs"),
      `pub struct EngineConfig {}\npub async fn start_runtime() {}\n`,
    );

    const exact = searchWorkspaceSymbols(root, "AppUpdater");
    expect(exact[0]).toMatchObject({ name: "AppUpdater", kind: "class", path: "src/updater.ts", line: 1 });

    const py = searchWorkspaceSymbols(root, "process_queue");
    expect(py[0]).toMatchObject({ name: "process_queue", kind: "def", path: "src/worker.py", line: 1 });

    const rs = searchWorkspaceSymbols(root, "start_runtime");
    expect(rs[0]).toMatchObject({ name: "start_runtime", kind: "fn", path: "src/main.rs", line: 2 });

    const local = searchWorkspaceSymbols(root, "localHelper");
    expect(local[0]).toMatchObject({ name: "localHelper", kind: "function", path: "src/updater.ts", line: 4 });

    const toolRes = findSymbolResult({ query: "AppUpdater", limit: 10 }, root);
    expect(toolRes.isError).not.toBe(true);
    expect(toolRes.content).toContain("src/updater.ts:1");
  });
});
