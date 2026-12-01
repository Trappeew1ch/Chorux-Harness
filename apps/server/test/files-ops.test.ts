import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspaceDir,
  listWorkspaceTree,
  WorkspaceConflictError,
  writeWorkspaceFile,
} from "../src/git-ops";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-files-ops-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("workspace file and folder creation", () => {
  test("creates folders and files safely and surfaces empty folders in tree listing", async () => {
    const madeDir = createWorkspaceDir(dir, "docs/specs");
    expect(madeDir.relPath).toBe("docs/specs");
    expect(existsSync(join(dir, "docs", "specs"))).toBe(true);

    const madeFile = writeWorkspaceFile(dir, "src/new-note.md", "# Notes\n", { createOnly: true });
    expect(madeFile.relPath).toBe("src/new-note.md");
    expect(readFileSync(join(dir, "src", "new-note.md"), "utf8")).toBe("# Notes\n");

    const tree = await listWorkspaceTree(dir);
    const docs = tree.entries.find((n) => n.name === "docs" && n.kind === "dir");
    const specs = docs?.children?.find((n) => n.name === "specs" && n.kind === "dir");
    expect(specs).toBeTruthy();
    const src = tree.entries.find((n) => n.name === "src" && n.kind === "dir");
    expect(src?.children?.some((n) => n.name === "new-note.md" && n.kind === "file")).toBe(true);
  });

  test("refuses createOnly overwrites, file/folder collisions, traversal, and .git mutations", () => {
    writeWorkspaceFile(dir, "existing.txt", "keep me");
    expect(() => writeWorkspaceFile(dir, "existing.txt", "", { createOnly: true })).toThrow(WorkspaceConflictError);
    expect(readFileSync(join(dir, "existing.txt"), "utf8")).toBe("keep me");

    createWorkspaceDir(dir, "assets");
    expect(() => writeWorkspaceFile(dir, "assets", "nope")).toThrow(WorkspaceConflictError);
    expect(() => createWorkspaceDir(dir, "existing.txt")).toThrow(WorkspaceConflictError);

    expect(() => createWorkspaceDir(dir, "../escape")).toThrow();
    expect(() => createWorkspaceDir(dir, ".git/hooks")).toThrow();
    expect(() => writeWorkspaceFile(dir, ".git/config", "bad")).toThrow();
  });
});
