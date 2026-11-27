import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { cases, files } from "./fixture.mjs";

const workspace = process.argv[2];
const runtimeFiles = new Set(process.argv[3] === "--chorux" ? [".git", ".chorux"] : [".git"]);
assert.deepEqual((await readdir(workspace)).filter((name) => !runtimeFiles.has(name)).sort(), Object.keys(files).sort());
for (const [name, content] of Object.entries(files)) {
  if (name !== "invoice.js") assert.equal(await readFile(join(workspace, name), "utf8"), content);
}
const { summarizeInvoice } = await import(pathToFileURL(join(workspace, "invoice.js")));
for (const { lines, expected } of cases()) {
  const before = structuredClone(lines);
  assert.deepEqual(summarizeInvoice(lines), expected);
  assert.deepEqual(lines, before);
}
