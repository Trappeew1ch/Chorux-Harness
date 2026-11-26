import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { MessageSquarePlus, RefreshCw, RotateCcw, X } from "lucide-react";
import type { Checkpoint } from "./types";
import { api } from "./api";
import { classNames, timeAgo } from "./util";

export interface DiffReviewNote {
  file: string;
  lineLabel: string;
  quote: string;
  comment: string;
}

interface Props {
  sessionId?: string;
  checkpoints: Checkpoint[];
  refreshToken: number;
  onClose: () => void;
  onRestore: (c: Checkpoint) => void;
  onSendReviewNotes: (notes: DiffReviewNote[]) => Promise<void>;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

interface DiffRow {
  text: string;
  cls: string;
  file: string;
  nottable: boolean;
  label: string; // "42" or "−18 (deleted)"
  oldLine: number | null;
  newLine: number | null;
}

interface StoredNote extends DiffReviewNote {
  id: string;
  side: "old" | "new";
  oldLine: number | null;
  newLine: number | null;
  oldCount: number;
  newCount: number;
  contentHash: string;
}

interface PlacedNote extends StoredNote {
  afterIndex: number; // -1 when the anchored file is absent from the current diff
}

interface NoteDraft {
  start: number;
  end: number;
  file: string;
  text: string;
}

interface StoredReview {
  version: 1;
  diffIdentity: string;
  savedAt: number;
  notes: StoredNote[];
}

const STORAGE_PREFIX = "chorux.diff-review.v1";

/** Stable across refreshes; line numbers and diff headers are deliberately excluded. */
export function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function diffReviewStorageKey(sessionId: string, checkpointId: string, diffIdentity: string): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(sessionId)}:${encodeURIComponent(checkpointId)}:${diffIdentity}`;
}

function reviewStoragePrefix(sessionId: string): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(sessionId)}:`;
}

function isStoredNote(value: unknown): value is StoredNote {
  if (!value || typeof value !== "object") return false;
  const note = value as Record<string, unknown>;
  const isLine = (line: unknown) => line === null || (typeof line === "number" && Number.isInteger(line) && line >= 0);
  return typeof note.id === "string"
    && typeof note.file === "string"
    && typeof note.lineLabel === "string"
    && typeof note.quote === "string"
    && typeof note.comment === "string"
    && (note.side === "old" || note.side === "new")
    && isLine(note.oldLine)
    && isLine(note.newLine)
    && typeof note.oldCount === "number" && Number.isInteger(note.oldCount) && note.oldCount >= 0
    && typeof note.newCount === "number" && Number.isInteger(note.newCount) && note.newCount >= 0
    && note.oldCount + note.newCount > 0
    && typeof note.contentHash === "string";
}

function parseStoredReview(raw: string | null): StoredReview | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredReview>;
    if (value.version !== 1 || typeof value.diffIdentity !== "string" || typeof value.savedAt !== "number") return null;
    if (!Array.isArray(value.notes) || !value.notes.every(isStoredNote)) return null;
    return value as StoredReview;
  } catch {
    return null;
  }
}

function readStoredNotes(sessionId: string | undefined, storageKey: string): StoredNote[] {
  if (!sessionId || typeof window === "undefined") return [];
  try {
    const exact = parseStoredReview(window.localStorage.getItem(storageKey));
    if (exact) return exact.notes;

    // A changed diff/checkpoint gets a new key. Carry the newest state for this
    // session forward, then let the content hashes re-anchor it below.
    const prefix = reviewStoragePrefix(sessionId);
    let newest: StoredReview | null = null;
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || key === storageKey || !key.startsWith(prefix)) continue;
      const candidate = parseStoredReview(window.localStorage.getItem(key));
      if (candidate && (!newest || candidate.savedAt > newest.savedAt)) newest = candidate;
    }
    return newest?.notes ?? [];
  } catch {
    return [];
  }
}

function writeStoredNotes(sessionId: string | undefined, storageKey: string, diffIdentity: string, notes: StoredNote[]): void {
  if (!sessionId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 1, diffIdentity, savedAt: Date.now(), notes,
    } satisfies StoredReview));
    // Keep one authoritative state per session so returning to an older diff
    // cannot resurrect notes that were already sent or resolved.
    const prefix = reviewStoragePrefix(sessionId);
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (key && key !== storageKey && key.startsWith(prefix)) window.localStorage.removeItem(key);
    }
  } catch {
    // Review notes still work in memory when storage is unavailable or full.
  }
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element && (element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)));
}

function lineClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "diff-meta";
  if (line.startsWith("diff --git") || line.startsWith("index ")) return "diff-file";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
  return "";
}

/** Number every line so notes can anchor to `file:line` like a real review. */
export function numberLines(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop(); // A trailing newline is not a source line.
  let file = "";
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  const meta = (text: string, cls = lineClass(text) || "diff-meta") => {
    rows.push({ text, cls, file, nottable: false, label: "", oldLine: null, newLine: null });
  };
  for (const text of lines) {
    if (text.startsWith("diff --git")) {
      const m = / b\/(.+)$/.exec(text);
      file = m ? m[1] : file;
      inHunk = false;
      meta(text, "diff-file");
      continue;
    }
    if (text.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (m) { oldNo = Number(m[1]); newNo = Number(m[2]); inHunk = true; }
      meta(text, "diff-hunk");
      continue;
    }
    if (!inHunk) {
      meta(text);
      continue;
    }
    if (text.startsWith("\\")) {
      meta(text);
      continue;
    }
    if (text.startsWith("+")) {
      rows.push({ text, cls: "diff-add", file, nottable: true, label: String(newNo), oldLine: null, newLine: newNo });
      newNo++;
    } else if (text.startsWith("-")) {
      rows.push({ text, cls: "diff-del", file, nottable: true, label: `${oldNo} (deleted)`, oldLine: oldNo, newLine: null });
      oldNo++;
    } else {
      rows.push({ text, cls: "", file, nottable: true, label: String(newNo), oldLine: oldNo, newLine: newNo });
      oldNo++;
      newNo++;
    }
  }
  return rows;
}

function countSides(rows: DiffRow[]): { oldCount: number; newCount: number } {
  let oldCount = 0;
  let newCount = 0;
  for (const row of rows) {
    if (!row.nottable) continue;
    if (row.cls !== "diff-add") oldCount++;
    if (row.cls !== "diff-del") newCount++;
  }
  return { oldCount, newCount };
}

/** Hash the logical old/new text, not +/- prefixes, hunk headers or line numbers. */
function contentHash(file: string, rows: DiffRow[], start: number, end: number): string {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (let i = start; i <= end; i++) {
    const row = rows[i];
    if (!row?.nottable || row.file !== file) continue;
    if (row.cls === "diff-add") newLines.push(row.text.slice(1));
    else if (row.cls === "diff-del") oldLines.push(row.text.slice(1));
    else { oldLines.push(row.text); newLines.push(row.text); }
  }
  return stableHash(JSON.stringify({ file, oldLines, newLines }));
}

export function createReviewNote(draft: NoteDraft, rows: DiffRow[], id: string): StoredNote | null {
  if (!draft.text.trim()) return null;
  const start = Math.min(draft.start, draft.end);
  const end = Math.max(draft.start, draft.end);
  const slice = rows.slice(start, end + 1).filter((row) => row.nottable && row.file === draft.file);
  if (!slice.length || rows.slice(start, end + 1).some((row) => row.file !== draft.file)) return null;
  const first = slice[0];
  const { oldCount, newCount } = countSides(slice);
  return {
    id,
    file: draft.file,
    side: first.cls === "diff-del" ? "old" : "new",
    oldLine: first.oldLine,
    newLine: first.newLine,
    oldCount,
    newCount,
    contentHash: contentHash(draft.file, rows, start, end),
    lineLabel: first.label,
    quote: slice.map((row) => row.text).join("\n").slice(0, 1200),
    comment: draft.text.trim().slice(0, 2000),
  };
}

function noteLine(note: StoredNote): number | null {
  return note.side === "old" ? note.oldLine : note.newLine;
}

function rowLine(row: DiffRow): number | null {
  return row.cls === "diff-del" ? row.oldLine : row.newLine;
}

function lineDistance(note: StoredNote, row: DiffRow): number {
  const from = noteLine(note);
  const to = rowLine(row);
  return from === null || to === null ? Number.MAX_SAFE_INTEGER : Math.abs(from - to);
}

function rangeEnd(rows: DiffRow[], start: number, note: StoredNote): number {
  let oldCount = 0;
  let newCount = 0;
  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    if (row.file !== note.file) break;
    if (!row.nottable) continue;
    if (row.cls !== "diff-add") oldCount++;
    if (row.cls !== "diff-del") newCount++;
    if (oldCount > note.oldCount || newCount > note.newCount) break;
    if (oldCount === note.oldCount && newCount === note.newCount) return i;
  }
  return -1;
}

export function reanchorReviewNotes(notes: StoredNote[], rows: DiffRow[]): PlacedNote[] {
  const claimed = new Set<number>();
  const choose = (candidates: number[], note: StoredNote): number => {
    let best = candidates[0];
    let bestScore = Number.POSITIVE_INFINITY;
    for (const index of candidates) {
      const end = rangeEnd(rows, index, note);
      let overlaps = false;
      for (let i = index; i <= end; i++) if (claimed.has(i)) { overlaps = true; break; }
      const distance = lineDistance(note, rows[index]);
      const score = (overlaps ? 1 : 0) * 1_000_000_000 + distance;
      if (score < bestScore) { best = index; bestScore = score; }
    }
    for (let i = best; i <= rangeEnd(rows, best, note); i++) claimed.add(i);
    return best;
  };

  return notes.map((note) => {
    const matches: number[] = [];
    const nearest: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row.nottable || row.file !== note.file) continue;
      nearest.push(i);
      const end = rangeEnd(rows, i, note);
      if (end >= 0 && contentHash(note.file, rows, i, end) === note.contentHash) matches.push(i);
    }
    if (!matches.length && !nearest.length) return { ...note, afterIndex: -1 };
    const start = choose(matches.length ? matches : nearest, note);
    const end = matches.length ? rangeEnd(rows, start, note) : start;
    const row = rows[start];
    return {
      ...note,
      side: row.cls === "diff-del" ? "old" : "new",
      oldLine: row.oldLine,
      newLine: row.newLine,
      lineLabel: row.label,
      afterIndex: end,
    };
  });
}

function firstLineInHunk(rows: DiffRow[], hunkIndex: number): number | null {
  for (let i = hunkIndex + 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.cls === "diff-hunk" || row.cls === "diff-file") break;
    if (row.nottable) return i;
  }
  return null;
}

export function hunkJumpTarget(rows: DiffRow[], currentIndex: number, direction: 1 | -1): number | null {
  const hunks = rows.map((row, index) => row.cls === "diff-hunk" ? index : -1).filter((index) => index >= 0);
  if (direction === 1) {
    for (const hunk of hunks) {
      if (hunk <= currentIndex) continue;
      const line = firstLineInHunk(rows, hunk);
      if (line !== null) return line;
    }
    return null;
  }

  const currentHunk = hunks.findLast((hunk) => hunk <= currentIndex);
  if (currentHunk !== undefined && currentIndex > currentHunk) {
    const line = firstLineInHunk(rows, currentHunk);
    if (line !== null && line < currentIndex) return line;
  }
  const boundary = currentHunk ?? currentIndex + 1;
  for (let i = hunks.length - 1; i >= 0; i--) {
    if (hunks[i] >= boundary) continue;
    const line = firstLineInHunk(rows, hunks[i]);
    if (line !== null) return line;
  }
  return null;
}

export function Diffs(props: Props) {
  const [diff, setDiff] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showCheckpoints, setShowCheckpoints] = useState(false);
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [loadedDiff, setLoadedDiff] = useState<{ sessionId: string; identity: string } | null>(null);
  const gutterRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const loadRequest = useRef(0);
  const sending = useRef(false);
  const [isSending, setIsSending] = useState(false);

  const checkpointId = props.checkpoints[0]?.id ?? "working-tree";
  const diffIdentity = useMemo(() => `diff-${stableHash(diff)}`, [diff]);
  const storageKey = props.sessionId ? diffReviewStorageKey(props.sessionId, checkpointId, diffIdentity) : "";
  const [review, setReview] = useState<{ key: string; notes: StoredNote[] }>(() => ({
    key: storageKey,
    notes: readStoredNotes(props.sessionId, storageKey),
  }));
  const notes = review.key === storageKey ? review.notes : [];

  async function load() {
    if (!props.sessionId) return;
    const sessionId = props.sessionId;
    const request = ++loadRequest.current;
    setLoading(true); setError("");
    try {
      const res = await api.diff(sessionId);
      if (request !== loadRequest.current) return;
      const nextDiff = res.diff === "(no changes)" ? "" : res.diff;
      setDiff(nextDiff);
      setFiles(res.files);
      setLoadedDiff({ sessionId, identity: `diff-${stableHash(nextDiff)}` });
    } catch (err) {
      if (request !== loadRequest.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 160);
    return () => { window.clearTimeout(timer); loadRequest.current++; };
  }, [props.sessionId, props.refreshToken]);

  useEffect(() => {
    setDraft(null);
    setReview({ key: storageKey, notes: readStoredNotes(props.sessionId, storageKey) });
  }, [props.sessionId, storageKey]);

  const rows = useMemo(() => numberLines(diff).slice(0, 20_000), [diff]);
  const adds = rows.filter((r) => r.cls === "diff-add").length;
  const dels = rows.filter((r) => r.cls === "diff-del").length;
  const placedNotes = useMemo(() => reanchorReviewNotes(notes, rows), [notes, rows]);
  const noteAfter = useMemo(() => {
    const map = new Map<number, PlacedNote[]>();
    for (const note of placedNotes) {
      if (note.afterIndex < 0) continue;
      const at = map.get(note.afterIndex) ?? [];
      at.push(note);
      map.set(note.afterIndex, at);
    }
    return map;
  }, [placedNotes]);
  const unplacedNotes = useMemo(() => placedNotes.filter((note) => note.afterIndex < 0), [placedNotes]);

  useEffect(() => {
    setCurrentIndex((previous) => rows[previous]?.nottable ? previous : rows.findIndex((row) => row.nottable));
  }, [rows]);

  useEffect(() => {
    if (!storageKey || !loadedDiff || loadedDiff.sessionId !== props.sessionId || loadedDiff.identity !== diffIdentity || review.key !== storageKey) return;
    const placedById = new Map(placedNotes.map((note) => [note.id, note]));
    const anchored = notes.map((note) => {
      const placed = placedById.get(note.id);
      if (!placed || placed.afterIndex < 0) return note;
      if (note.lineLabel === placed.lineLabel && note.side === placed.side && note.oldLine === placed.oldLine && note.newLine === placed.newLine) return note;
      return { ...note, lineLabel: placed.lineLabel, side: placed.side, oldLine: placed.oldLine, newLine: placed.newLine };
    });
    if (anchored.some((note, index) => note !== notes[index])) {
      setReview((previous) => previous.key === storageKey ? { ...previous, notes: anchored } : previous);
      return;
    }
    writeStoredNotes(props.sessionId, storageKey, diffIdentity, notes);
  }, [diffIdentity, loadedDiff, notes, placedNotes, props.sessionId, review.key, storageKey]);

  function startNote(index: number, shift: boolean) {
    const row = rows[index];
    if (!row?.nottable) return;
    setCurrentIndex(index);
    if (shift && draft && draft.file === row.file) {
      setDraft({ ...draft, end: index });
      return;
    }
    setDraft({ start: index, end: index, file: row.file, text: "" });
  }

  function saveDraft() {
    if (!draft) { setDraft(null); return; }
    const note = createReviewNote(draft, rows, crypto.randomUUID());
    if (note) setReview((previous) => previous.key === storageKey ? { ...previous, notes: [...previous.notes, note] } : previous);
    setDraft(null);
  }

  function resolveNote(id: string) {
    setReview((previous) => previous.key === storageKey ? { ...previous, notes: previous.notes.filter((note) => note.id !== id) } : previous);
  }

  async function sendNotes() {
    if (!notes.length || sending.current) return;
    sending.current = true;
    setIsSending(true);
    const ids = new Set(notes.map((note) => note.id));
    const keep = (items: StoredNote[]) => items.filter((note) => !ids.has(note.id));
    try {
      await props.onSendReviewNotes(placedNotes.map(({ file, lineLabel, quote, comment }) => ({ file, lineLabel, quote, comment })));
      writeStoredNotes(props.sessionId, storageKey, diffIdentity, keep(readStoredNotes(props.sessionId, storageKey)));
      setReview((previous) => ({ ...previous, notes: keep(previous.notes) }));
      setDraft(null);
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      sending.current = false;
      setIsSending(false);
    }
  }

  function jumpHunk(direction: 1 | -1) {
    const target = hunkJumpTarget(rows, currentIndex, direction);
    if (target === null) return;
    setDraft(null);
    setCurrentIndex(target);
    const gutter = gutterRefs.current[target];
    gutter?.focus({ preventScroll: true });
    gutter?.closest(".diff-line-wrap")?.scrollIntoView({ block: "center" });
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing || isTypingTarget(event.target)) return;
    if (event.key === "c") {
      event.preventDefault();
      const index = rows[currentIndex]?.nottable ? currentIndex : rows.findIndex((row) => row.nottable);
      if (index >= 0) startNote(index, false);
    } else if (event.key === "n" || event.key === "p") {
      event.preventDefault();
      jumpHunk(event.key === "n" ? 1 : -1);
    }
  }

  function renderNote(note: PlacedNote, unplaced = false) {
    return (
      <div className="diff-note" key={note.id}>
        <div className="diff-note-head">
          <b>{note.file}:{note.lineLabel}{unplaced ? " (not in current diff)" : ""}</b>
          <button title="Resolve this note" onClick={() => resolveNote(note.id)}><X size={11} /></button>
        </div>
        <pre className="diff-note-quote">{note.quote}</pre>
        <p>{note.comment}</p>
      </div>
    );
  }

  return (
    <div className="diff-pane" tabIndex={0} aria-label="Diff review" onKeyDown={onKeyDown}>
      <div className="diff-stats">
        <span>{files.length} changed file{files.length === 1 ? "" : "s"}</span>
        <span className="add-text">+{adds}</span>
        <span className="del-text">−{dels}</span>
        {notes.length > 0 && (
          <button className="primary-mini diff-send" onClick={() => void sendNotes()} disabled={isSending} title="Send all notes as one message to the agent">
            <MessageSquarePlus size={12} /> Send {notes.length} note{notes.length > 1 ? "s" : ""}
          </button>
        )}
        <button className="icon-btn diff-refresh" onClick={() => void load()} title="Refresh"><RefreshCw size={13} className={classNames(loading && "spin")} /></button>
      </div>

      {props.checkpoints.length > 0 && <button className="checkpoints-toggle" aria-expanded={showCheckpoints} onClick={() => setShowCheckpoints((v) => !v)}>
        <RotateCcw size={12} /> Checkpoints ({props.checkpoints.length}) {showCheckpoints ? "▾" : "▸"}
      </button>}
      {showCheckpoints && props.checkpoints.length > 0 && (
        <div className="checkpoint-list">
          {props.checkpoints.slice(0, 12).map((c) => (
            <div className="checkpoint-row" key={c.id}>
              <span className="cp-commit">{c.commit.slice(0, 7)}</span>
              <span className="cp-label">{c.label}</span>
              <span className="cp-time">{timeAgo(c.createdAt)}</span>
              <button className="ghost-mini" onClick={() => {
                if (window.confirm(`Restore the working tree to "${c.label}"? Files changed after this point will be rolled back.`)) props.onRestore(c);
              }}>Restore</button>
            </div>
          ))}
        </div>
      )}

      <div className="diff-body">
        {error && <div className="diff-error">{error}</div>}
        {!error && !diff.trim() && !loading && <p className="canvas-empty">No file changes yet.</p>}
        {diff.trim() && (
          <div className="diff-full">
            {rows.map((row, i) => (
              <div key={i} className="diff-line-wrap">
                <div
                  className={classNames("diff-line", row.cls)}
                  aria-current={currentIndex === i ? "true" : undefined}
                  onClick={() => {
                    if (!row.nottable) return;
                    setCurrentIndex(i);
                    gutterRefs.current[i]?.focus({ preventScroll: true });
                  }}
                >
                  {row.nottable && (
                    <button
                      ref={(element) => { gutterRefs.current[i] = element; }}
                      className="diff-gutter"
                      title="Add a review note on this line (c; Shift-click to extend the range)"
                      onFocus={() => setCurrentIndex(i)}
                      onClick={(e) => startNote(i, e.shiftKey)}
                    >+</button>
                  )}
                  <span className="diff-text">{row.text || " "}</span>
                </div>
                {draft && i === draft.end && (
                  <div className="diff-note-editor">
                    <textarea
                      autoFocus
                      value={draft.text}
                      placeholder={`Note on ${draft.file}:${rows[Math.min(draft.start, draft.end)]?.label ?? ""} — what should the agent change?`}
                      onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveDraft(); }
                        if (e.key === "Escape") setDraft(null);
                      }}
                    />
                    <div className="diff-note-actions">
                      <span>⌘↵ save · Esc cancel · Shift-click lines to extend</span>
                      <button className="ghost-mini" onClick={() => setDraft(null)}>Cancel</button>
                      <button className="primary-mini" onClick={saveDraft}>Save note</button>
                    </div>
                  </div>
                )}
                {noteAfter.get(i)?.map((note) => renderNote(note))}
              </div>
            ))}
            {diff.split("\n").length > 20_000 && <div className="diff-more">Diff truncated at 20,000 lines.</div>}
          </div>
        )}
        {unplacedNotes.map((note) => renderNote(note, true))}
      </div>
    </div>
  );
}
