import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { PersistentShell } from "../packages/tools/src/shell";

const directory = await mkdtemp(join(tmpdir(), "chorux windows shell "));
const shell = new PersistentShell(directory);
try {
  const first = await shell.run('mkdir child && cd child && printf "chorux-shell-ready"');
  assert.equal(first.exitCode, 0, first.stdout);
  assert.match(first.stdout, /chorux-shell-ready/);
  assert.ok(isAbsolute(first.cwd), `Git Bash returned a non-native working directory: ${first.cwd}`);
  const expected = await realpath(join(directory, "child"));
  assert.equal(relative(expected, await realpath(first.cwd)), "");
  const second = await shell.run("(test -d ../child || exit 1; exit 7)");
  assert.equal(second.exitCode, 7, second.stdout);
} finally {
  try { await shell.run("cd /"); } catch { /* ignore cleanup chdir error */ }
  shell.dispose();
  await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
}
