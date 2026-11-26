import { describe, expect, test } from "bun:test";
import {
  createReviewNote,
  diffReviewStorageKey,
  hunkJumpTarget,
  isTypingTarget,
  numberLines,
  reanchorReviewNotes,
  stableHash,
} from "../apps/desktop/src/Diffs";

const BASE_DIFF = `diff --git a/src/example.ts b/src/example.ts
index 1111111..2222222 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -10,3 +10,4 @@
 before
-old value
+new value
+extra
 after
@@ -40,2 +41,2 @@
 second context
-old two
+new two
`;

function indexOfText(rows: ReturnType<typeof numberLines>, text: string): number {
  const index = rows.findIndex((row) => row.text === text);
  if (index < 0) throw new Error(`Missing fixture row: ${text}`);
  return index;
}

describe("diff review notes", () => {
  test("re-anchors a quoted old/new range by content when line numbers shift", () => {
    const rows = numberLines(BASE_DIFF);
    const note = createReviewNote({
      start: indexOfText(rows, "+new value"),
      end: indexOfText(rows, "+extra"),
      file: "src/example.ts",
      text: "Keep both lines together",
    }, rows, "note-1");
    expect(note).not.toBeNull();
    if (!note) return;

    const shifted = BASE_DIFF.replace(
      "@@ -10,3 +10,4 @@",
      "@@ -50,6 +50,7 @@\n inserted one\n inserted two",
    );
    const [placed] = reanchorReviewNotes([note], numberLines(shifted));
    expect(placed.lineLabel).toBe("53");
    expect(placed.afterIndex).toBe(indexOfText(numberLines(shifted), "+extra"));
    expect(placed.quote).toBe("+new value\n+extra");
    expect(placed.comment).toBe("Keep both lines together");
  });

  test("re-anchors deleted old-side content when line numbers shift", () => {
    const rows = numberLines(BASE_DIFF);
    const note = createReviewNote({
      start: indexOfText(rows, "-old two"),
      end: indexOfText(rows, "-old two"),
      file: "src/example.ts",
      text: "Why was this removed?",
    }, rows, "note-old-side");
    expect(note).not.toBeNull();
    if (!note) return;

    const shifted = BASE_DIFF.replace("@@ -40,2 +41,2 @@", "@@ -80,2 +81,2 @@");
    const [placed] = reanchorReviewNotes([note], numberLines(shifted));
    expect(placed.side).toBe("old");
    expect(placed.lineLabel).toBe("81 (deleted)");
    expect(placed.afterIndex).toBe(indexOfText(numberLines(shifted), "-old two"));
  });

  test("falls back to the nearest line in the same file when content changes", () => {
    const rows = numberLines(BASE_DIFF);
    const note = createReviewNote({
      start: indexOfText(rows, "+new value"),
      end: indexOfText(rows, "+new value"),
      file: "src/example.ts",
      text: "Check this value",
    }, rows, "note-2");
    expect(note).not.toBeNull();
    if (!note) return;

    const changed = `diff --git a/src/example.ts b/src/example.ts
--- a/src/example.ts
+++ b/src/example.ts
@@ -20,3 +20,3 @@
 first
+changed value
 last
`;
    const changedRows = numberLines(changed);
    const [placed] = reanchorReviewNotes([note], changedRows);
    expect(placed.afterIndex).toBe(indexOfText(changedRows, " first"));
    expect(placed.lineLabel).toBe("20");
  });

  test("keeps notes whose file is absent available for resolve or batched send", () => {
    const rows = numberLines(BASE_DIFF);
    const note = createReviewNote({
      start: indexOfText(rows, "+new value"),
      end: indexOfText(rows, "+new value"),
      file: "src/example.ts",
      text: "Do not lose this",
    }, rows, "note-3");
    expect(note).not.toBeNull();
    if (!note) return;

    const [placed] = reanchorReviewNotes([note], numberLines(""));
    expect(placed.afterIndex).toBe(-1);
    expect(placed.comment).toBe("Do not lose this");
  });

  test("normalizes reverse Shift-click ranges without changing their quote", () => {
    const rows = numberLines(BASE_DIFF);
    const note = createReviewNote({
      start: indexOfText(rows, "+extra"),
      end: indexOfText(rows, "+new value"),
      file: "src/example.ts",
      text: "Range note",
    }, rows, "note-4");
    expect(note?.quote).toBe("+new value\n+extra");
    expect(note?.lineLabel).toBe("11");
  });

  test("treats +++ content inside a hunk as an added source line", () => {
    const rows = numberLines(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-old
+++added
`);
    expect(rows.find((row) => row.text === "+++added")?.cls).toBe("diff-add");
  });
});

describe("diff review keyboard and storage", () => {
  test("the shortcut guard identifies editable targets", () => {
    const target = (tagName: string, isContentEditable = false) => ({ tagName, isContentEditable }) as unknown as HTMLElement;
    expect(isTypingTarget(target("INPUT"))).toBe(true);
    expect(isTypingTarget(target("TEXTAREA"))).toBe(true);
    expect(isTypingTarget(target("SELECT"))).toBe(true);
    expect(isTypingTarget(target("DIV", true))).toBe(true);
    expect(isTypingTarget(target("BUTTON"))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  test("n/p move between hunks and p first visits the current hunk start", () => {
    const rows = numberLines(BASE_DIFF);
    const firstLine = indexOfText(rows, " before");
    const secondLine = indexOfText(rows, " second context");
    expect(hunkJumpTarget(rows, firstLine, 1)).toBe(secondLine);
    expect(hunkJumpTarget(rows, indexOfText(rows, "+new two"), -1)).toBe(secondLine);
    expect(hunkJumpTarget(rows, secondLine, -1)).toBe(firstLine);
    expect(hunkJumpTarget(rows, firstLine, -1)).toBeNull();
  });

  test("storage identity includes session, checkpoint and diff", () => {
    const base = diffReviewStorageKey("session-1", "checkpoint-1", "diff-abc");
    expect(base).not.toBe(diffReviewStorageKey("session-2", "checkpoint-1", "diff-abc"));
    expect(base).not.toBe(diffReviewStorageKey("session-1", "checkpoint-2", "diff-abc"));
    expect(base).not.toBe(diffReviewStorageKey("session-1", "checkpoint-1", "diff-def"));
    expect(stableHash("same content")).toBe(stableHash("same content"));
  });
});
