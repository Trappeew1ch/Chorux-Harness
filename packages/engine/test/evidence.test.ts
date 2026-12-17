import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureEvidenceBasis, directoryCheck, directCheck, filteredCheck } from "../src/evidence";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chorux-evidence-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("detects a same-size replacement with the same mtime", async () => {
  const file = join(dir, "main.ts");
  const time = new Date("2026-01-01T00:00:00Z");
  writeFileSync(file, "export const x = 1;");
  utimesSync(file, time, time);
  const before = await captureEvidenceBasis(dir);
  expect(before?.scope).toBe("directory");
  writeFileSync(file, "export const x = 2;");
  utimesSync(file, time, time);
  const after = await captureEvidenceBasis(dir);
  expect(after?.digest).toHaveLength(64);
  expect(after?.digest).not.toBe(before?.digest);
  expect(after?.environment).toBe(before?.environment);
});

test("distinguishes a Git tree and ignores private runtime files", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(dir, "source.txt"), "a");
  git("add", "source.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "initial");
  const before = await captureEvidenceBasis(dir);
  expect(before?.scope).toBe("git");
  expect(before?.revision).toBe(git("rev-parse", "HEAD").toString().trim());
  mkdirSync(join(dir, ".chorux"));
  writeFileSync(join(dir, ".chorux", "session.log"), "ignored");
  expect((await captureEvidenceBasis(dir))?.digest).toBe(before?.digest);
  writeFileSync(join(dir, "source.txt"), "b");
  const after = await captureEvidenceBasis(dir);
  expect(after?.digest).toHaveLength(64);
  expect(after?.digest).not.toBe(before?.digest);
  expect(after?.revision).toBe(before?.revision);
});

test("accepts direct foreground checks and rejects shell lists and dry runs", () => {
  expect(directCheck({ command: "bun run typecheck" })?.label).toBe("typecheck");
  expect(directCheck({ command: "bun x tsc -p tsconfig.json --noEmit" })?.label).toBe("tsc");
  expect(directCheck({ command: "/Users/dev/.bun/bin/bun test packages/core/test" })?.label).toBe("test");
  expect(directCheck({ command: "./node_modules/.bin/tsc --noEmit" })?.label).toBe("tsc");
  expect(directCheck({ command: "go test ./..." })?.label).toBe("test");
  expect(directCheck({ command: "node --test example.test.js" })?.label).toBe("test");
  expect(directCheck({ command: "node --test example.test.js || true" })).toBeUndefined();
  expect(directCheck({ command: "bun test || true" })).toBeUndefined();
  expect(directCheck({ command: "bun\ntest x" })).toBeUndefined();
  expect(directCheck({ command: "make test -kn" })).toBeUndefined();
  expect(directCheck({ command: "cargo test --no-run" })).toBeUndefined();
  expect(directCheck({ command: "bun test", run_in_background: true })).toBeUndefined();
});

test("recognizes a check with only a tail output filter", () => {
  const check = directCheck({ command: "node --test example.test.js" });
  expect(filteredCheck({ command: "node --test example.test.js 2>&1 | tail -20" })).toEqual(check);
  expect(filteredCheck({ command: "node --test example.test.js | tail -n 20" })).toEqual(check);
  expect(filteredCheck({ command: "node --test example.test.js | tail -20; echo done" })).toBeUndefined();
  expect(filteredCheck({ command: "node --test example.test.js | tail -20 > result.log" })).toBeUndefined();
  expect(filteredCheck({ command: "node --test example.test.js | tail -20", run_in_background: true })).toBeUndefined();
});

test("only a literal cd followed by one direct check may provide scoped evidence", () => {
  expect(directoryCheck({ command: 'cd "apps/my project" && bun test' })?.folder).toBe("apps/my project");
  for (const command of ["cd app && bun test || true", "cd app && bun test; echo ok", "cd $HOME && bun test",
    "cd app && bun test | tail", "cd app && bun test --dry-run", "cd app && cd x && bun test"]) {
    expect(directoryCheck({ command })).toBeUndefined();
  }
  expect(directoryCheck({ command: "cd app && bun test", run_in_background: true })).toBeUndefined();
});
