import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  Check, Columns2, GitCommitHorizontal, MessageSquarePlus, PanelLeft,
  RefreshCw, RotateCcw, Rows2, Search, Undo2, X,
} from "lucide-react";
import type { Checkpoint } from "./types";
import { api } from "./api";
import { renderHighlightedLine } from "./syntax";
import { baseName, classNames, timeAgo } from "./util";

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

type FileStatus = "M" | "A" | "D" | "R" | "?";

interface ParsedHunk {
  id: string;
  headerIndex: number;
  startIndex: number;
  endIndex: number;
  headerText: string;
  patch: string;
}

interface ParsedDiffFile {
  path: string;
  status: FileStatus;
  adds: number;
  dels: number;
  headerStartIndex: number;
  endIndex: number;
  hunks: ParsedHunk[];
  hasPatchRows: boolean;
}

interface SplitPair {
  leftIndex: number | null;
  rightIndex: number | null;
}

interface GitStatusSummary {
  branch?: string;
  stagedCount: number;
  changedCount: number;
  stagedFiles: Set<string>;
}

type ConfirmAction =
  | { kind: "file"; file: string }
  | { kind: "hunk"; hunkId: string; file: string; patch: string }
  | { kind: "checkpoint"; checkpoint: Checkpoint }
  | null;

const STORAGE_PREFIX = "chorux.diff-review.v1";
const VIEWED_STORAGE_PREFIX = "chorux.diff-viewed.v1";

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

function viewedStorageKey(sessionId: string): string {
  return `${VIEWED_STORAGE_PREFIX}:${encodeURIComponent(sessionId)}`;
}

function readViewedFiles(sessionId: string | undefined): Record<string, boolean> {
  if (!sessionId || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(viewedStorageKey(sessionId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === true) out[k] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function writeViewedFiles(sessionId: string | undefined, map: Record<string, boolean>): void {
  if (!sessionId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(viewedStorageKey(sessionId), JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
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

function parseDiffSections(rows: DiffRow[], extraFiles: string[]): ParsedDiffFile[] {
  const parsed: ParsedDiffFile[] = [];
  const seen = new Set<string>();

  let i = 0;
  while (i < rows.length) {
    const startRow = rows[i];
    if (!startRow.text.startsWith("diff --git")) {
      i++;
      continue;
    }
    const path = startRow.file || `file-${i}`;
    seen.add(path);
    const headerStartIndex = i;
    const fileHeaderLines: string[] = [];
    let status: FileStatus = "M";
    let adds = 0;
    let dels = 0;
    const hunks: ParsedHunk[] = [];

    let j = i;
    while (j < rows.length && (j === i || !rows[j].text.startsWith("diff --git"))) {
      const r = rows[j];
      if (r.cls === "diff-hunk") break;
      fileHeaderLines.push(r.text);
      if (r.text.startsWith("new file mode") || r.text === "--- /dev/null") status = "A";
      else if (r.text.startsWith("deleted file mode") || r.text === "+++ /dev/null") status = "D";
      else if (r.text.startsWith("rename from")) status = "R";
      j++;
    }

    // Ensure patch headers always contain --- and +++ lines for git apply
    const hasOld = fileHeaderLines.some((l) => l.startsWith("--- "));
    const hasNew = fileHeaderLines.some((l) => l.startsWith("+++ "));
    if (!hasOld) fileHeaderLines.push(status === "A" ? "--- /dev/null" : `--- a/${path}`);
    if (!hasNew) fileHeaderLines.push(status === "D" ? "+++ /dev/null" : `+++ b/${path}`);
    const fileHeaderPrefix = fileHeaderLines.join("\n");

    while (j < rows.length && !rows[j].text.startsWith("diff --git")) {
      const r = rows[j];
      if (r.cls === "diff-hunk") {
        const headerIndex = j;
        const hunkLines: string[] = [r.text];
        j++;
        while (j < rows.length && !rows[j].text.startsWith("diff --git") && rows[j].cls !== "diff-hunk") {
          const hr = rows[j];
          hunkLines.push(hr.text);
          if (hr.cls === "diff-add") adds++;
          else if (hr.cls === "diff-del") dels++;
          j++;
        }
        hunks.push({
          id: `${path}:${headerIndex}`,
          headerIndex,
          startIndex: headerIndex + 1,
          endIndex: j - 1,
          headerText: r.text,
          patch: `${fileHeaderPrefix}\n${hunkLines.join("\n")}\n`,
        });
      } else {
        j++;
      }
    }

    parsed.push({
      path,
      status,
      adds,
      dels,
      headerStartIndex,
      endIndex: j - 1,
      hunks,
      hasPatchRows: true,
    });
    i = j;
  }

  for (const extra of extraFiles) {
    if (!extra || seen.has(extra)) continue;
    seen.add(extra);
    parsed.push({
      path: extra,
      status: "M",
      adds: 0,
      dels: 0,
      headerStartIndex: -1,
      endIndex: -1,
      hunks: [],
      hasPatchRows: false,
    });
  }

  return parsed;
}

function buildSplitPairs(rows: DiffRow[], start: number, end: number): SplitPair[] {
  const pairs: SplitPair[] = [];
  let i = start;
  while (i <= end) {
    const row = rows[i];
    if (!row || row.cls === "diff-file" || row.cls === "diff-hunk") {
      i++;
      continue;
    }
    if (!row.nottable) {
      pairs.push({ leftIndex: i, rightIndex: null });
      i++;
      continue;
    }
    if (row.cls === "") {
      pairs.push({ leftIndex: i, rightIndex: i });
      i++;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (i <= end && rows[i]?.cls === "diff-del") {
      dels.push(i);
      i++;
    }
    while (i <= end && rows[i]?.cls === "diff-add") {
      adds.push(i);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      pairs.push({
        leftIndex: dels[k] ?? null,
        rightIndex: adds[k] ?? null,
      });
    }
  }
  return pairs;
}

function parseGitStatusPayload(payload: unknown, fallbackChanged: number): GitStatusSummary {
  const obj = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (!obj) return { stagedCount: 0, changedCount: fallbackChanged, stagedFiles: new Set() };

  const branch = typeof obj.branch === "string" ? obj.branch : undefined;
  const stagedFiles = new Set<string>();
  let stagedCount = 0;
  let changedCount = fallbackChanged;

  if (Array.isArray(obj.staged)) {
    for (const item of obj.staged) {
      if (typeof item === "string") stagedFiles.add(item);
      else if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
        stagedFiles.add((item as { path: string }).path);
      }
    }
    stagedCount = obj.staged.length;
  } else if (typeof obj.staged === "number") {
    stagedCount = obj.staged;
  } else if (typeof obj.stagedCount === "number") {
    stagedCount = obj.stagedCount;
  }

  if (typeof obj.changedCount === "number") changedCount = obj.changedCount;
  else if (typeof obj.changed === "number") changedCount = obj.changed;
  else if (Array.isArray(obj.files)) {
    changedCount = obj.files.length;
    for (const f of obj.files) {
      if (f && typeof f === "object") {
        const entry = f as { path?: unknown; staged?: unknown };
        if (entry.staged === true && typeof entry.path === "string") {
          stagedFiles.add(entry.path);
        }
      }
    }
    if (stagedFiles.size > 0 && stagedCount === 0) stagedCount = stagedFiles.size;
  }

  return { branch, stagedCount, changedCount, stagedFiles };
}

function renderDiffLineSource(row: DiffRow, highlighted: ReactNode): ReactNode {
  if (!row.nottable) return row.text || " ";
  const hasSigil = row.text.startsWith("+") || row.text.startsWith("-") || row.text.startsWith(" ");
  const sigil = hasSigil ? row.text[0] : " ";
  return (
    <>
      <span className="diff-sigil" aria-hidden="true">{sigil}</span>
      <span className="diff-code">{highlighted || " "}</span>
    </>
  );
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
  const fileRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const loadRequest = useRef(0);
  const sending = useRef(false);
  const [isSending, setIsSending] = useState(false);

  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [showSidebar, setShowSidebar] = useState(true);
  const [fileFilter, setFileFilter] = useState("");
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [viewedFiles, setViewedFiles] = useState<Record<string, boolean>>(() => readViewedFiles(props.sessionId));
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [revertingKey, setRevertingKey] = useState<string | null>(null);

  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [stageAllOnCommit, setStageAllOnCommit] = useState(true);
  const [gitNotice, setGitNotice] = useState("");

  const checkpointId = props.checkpoints[0]?.id ?? "working-tree";
  const diffIdentity = useMemo(() => `diff-${stableHash(diff)}`, [diff]);
  const storageKey = props.sessionId ? diffReviewStorageKey(props.sessionId, checkpointId, diffIdentity) : "";
  const [review, setReview] = useState<{ key: string; notes: StoredNote[] }>(() => ({
    key: storageKey,
    notes: readStoredNotes(props.sessionId, storageKey),
  }));
  const notes = review.key === storageKey ? review.notes : [];

  useEffect(() => {
    setViewedFiles(readViewedFiles(props.sessionId));
    setConfirmAction(null);
    setCommitOpen(false);
    setCommitMessage("");
    setGitNotice("");
  }, [props.sessionId]);

  async function fetchGitStatus(sessionId: string, fallbackChanged: number, request: number) {
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/git/status`);
      if (!res.ok) return;
      const body = await res.json();
      if (request !== loadRequest.current) return;
      const summary = parseGitStatusPayload(body, fallbackChanged);
      setGitStatus(summary);
      if (summary.stagedCount > 0) setStageAllOnCommit(false);
    } catch {
      // Optional status route; degrade cleanly to diff file count.
    }
  }

  async function load() {
    if (!props.sessionId) return;
    const sessionId = props.sessionId;
    const request = ++loadRequest.current;
    setLoading(true);
    setError("");
    try {
      const res = await api.diff(sessionId);
      if (request !== loadRequest.current) return;
      const nextDiff = res.diff === "(no changes)" ? "" : res.diff;
      setDiff(nextDiff);
      setFiles(res.files);
      setLoadedDiff({ sessionId, identity: `diff-${stableHash(nextDiff)}` });
      void fetchGitStatus(sessionId, res.files.length, request);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId, props.refreshToken]);

  useEffect(() => {
    setDraft(null);
    setReview({ key: storageKey, notes: readStoredNotes(props.sessionId, storageKey) });
  }, [props.sessionId, storageKey]);

  const rows = useMemo(() => numberLines(diff).slice(0, 20_000), [diff]);
  const adds = useMemo(() => rows.filter((r) => r.cls === "diff-add").length, [rows]);
  const dels = useMemo(() => rows.filter((r) => r.cls === "diff-del").length, [rows]);
  const parsedFiles = useMemo(() => parseDiffSections(rows, files), [rows, files]);
  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    return q ? parsedFiles.filter((f) => f.path.toLowerCase().includes(q)) : parsedFiles;
  }, [parsedFiles, fileFilter]);

  const highlightedRows = useMemo(
    () => rows.map((row) => {
      if (!row.nottable) return null;
      const hasSigil = row.text.startsWith("+") || row.text.startsWith("-") || row.text.startsWith(" ");
      const source = hasSigil ? row.text.slice(1) : row.text;
      return source ? renderHighlightedLine(source, row.file) : "";
    }),
    [rows],
  );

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
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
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
    gutter?.closest(".diff-line-wrap, .diff-split-row")?.scrollIntoView({ block: "center" });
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

  function toggleViewed(filePath: string) {
    setViewedFiles((prev) => {
      const next = { ...prev };
      if (next[filePath]) delete next[filePath];
      else next[filePath] = true;
      writeViewedFiles(props.sessionId, next);
      return next;
    });
  }

  function selectSidebarFile(filePath: string) {
    setActiveFile(filePath);
    const el = fileRefs.current[filePath];
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  async function executeRevert(target: Exclude<ConfirmAction, null | { kind: "checkpoint" }>) {
    if (!props.sessionId || revertingKey) return;
    const key = target.kind === "file" ? `file:${target.file}` : `hunk:${target.hunkId}`;
    setRevertingKey(key);
    setError("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/git/revert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          target.kind === "file"
            ? { file: target.file }
            : { file: target.file, patch: target.patch },
        ),
      });
      const text = await res.text();
      let parsed: { error?: string; detail?: string } | null = null;
      try { parsed = text ? JSON.parse(text) as { error?: string; detail?: string } : null; } catch { /* ignore */ }
      if (!res.ok) throw new Error(parsed?.error ?? parsed?.detail ?? `Revert failed (${res.status})`);
      setConfirmAction(null);
      setGitNotice(target.kind === "file" ? `Reverted ${baseName(target.file)}` : "Reverted hunk");
      props.onToast(target.kind === "file" ? `Reverted ${target.file}` : "Reverted hunk", "success");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      props.onToast(msg, "error");
    } finally {
      setRevertingKey(null);
    }
  }

  async function handleStageAll() {
    if (!props.sessionId || gitBusy) return;
    setGitBusy(true);
    setError("");
    setGitNotice("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/git/stage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const text = await res.text();
      let parsed: { error?: string; detail?: string } | null = null;
      try { parsed = text ? JSON.parse(text) as { error?: string; detail?: string } : null; } catch { /* ignore */ }
      if (!res.ok) throw new Error(parsed?.error ?? parsed?.detail ?? `Stage failed (${res.status})`);
      setGitNotice("Staged all changes");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      props.onToast(msg, "error");
    } finally {
      setGitBusy(false);
    }
  }

  async function handleCommit(e: React.FormEvent) {
    e.preventDefault();
    if (!props.sessionId || gitBusy || !commitMessage.trim()) return;
    setGitBusy(true);
    setError("");
    setGitNotice("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(props.sessionId)}/git/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: commitMessage.trim(),
          stageAll: stageAllOnCommit,
        }),
      });
      const text = await res.text();
      let parsed: { error?: string; detail?: string; commit?: string } | null = null;
      try { parsed = text ? JSON.parse(text) as { error?: string; detail?: string; commit?: string } : null; } catch { /* ignore */ }
      if (!res.ok) throw new Error(parsed?.error ?? parsed?.detail ?? `Commit failed (${res.status})`);
      setCommitMessage("");
      setCommitOpen(false);
      setGitNotice(parsed?.commit ? `Committed ${parsed.commit.slice(0, 7)}` : "Committed");
      props.onToast("Changes committed", "success");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      props.onToast(msg, "error");
    } finally {
      setGitBusy(false);
    }
  }

  function renderNote(note: PlacedNote, unplaced = false) {
    return (
      <div className="diff-note" key={note.id}>
        <div className="diff-note-head">
          <b>{note.file}:{note.lineLabel}{unplaced ? " (not in current diff)" : ""}</b>
          <button type="button" title="Resolve this note" onClick={() => resolveNote(note.id)}><X size={11} /></button>
        </div>
        <pre className="diff-note-quote">{note.quote}</pre>
        <p>{note.comment}</p>
      </div>
    );
  }

  function renderDraftEditor() {
    if (!draft) return null;
    return (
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
          <button type="button" className="ghost-mini" onClick={() => setDraft(null)}>Cancel</button>
          <button type="button" className="primary-mini" onClick={saveDraft}>Save note</button>
        </div>
      </div>
    );
  }

  const changedCount = gitStatus?.changedCount ?? parsedFiles.length;
  const stagedCount = gitStatus?.stagedCount ?? 0;
  const viewedCount = parsedFiles.filter((f) => viewedFiles[f.path]).length;

  return (
    <div className="diff-pane" tabIndex={0} aria-label="Diff review" onKeyDown={onKeyDown}>
      <div className="diff-stats diff-git-bar">
        <button
          type="button"
          className={classNames("icon-btn", showSidebar && "active")}
          title={showSidebar ? "Hide changed files sidebar" : "Show changed files sidebar"}
          aria-pressed={showSidebar}
          onClick={() => setShowSidebar((v) => !v)}
        >
          <PanelLeft size={13} />
        </button>
        {gitStatus?.branch && <span className="diff-branch" title="Current branch">{gitStatus.branch}</span>}
        <span>{changedCount} changed file{changedCount === 1 ? "" : "s"}</span>
        {stagedCount > 0 && <span className="diff-staged-pill">{stagedCount} staged</span>}
        <span className="add-text">+{adds}</span>
        <span className="del-text">−{dels}</span>
        {parsedFiles.length > 0 && (
          <span className="diff-viewed-count" title="Reviewed files">{viewedCount}/{parsedFiles.length} viewed</span>
        )}
        {gitNotice && <span className="diff-git-notice" role="status">{gitNotice}</span>}

        <div className="diff-toolbar-right">
          <div className="diff-view-toggle" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={classNames("ghost-mini", viewMode === "unified" && "active")}
              aria-pressed={viewMode === "unified"}
              onClick={() => setViewMode("unified")}
              title="Unified diff view"
            >
              <Rows2 size={11} /> Unified
            </button>
            <button
              type="button"
              className={classNames("ghost-mini", viewMode === "split" && "active")}
              aria-pressed={viewMode === "split"}
              onClick={() => setViewMode("split")}
              title="Side-by-side split diff view"
            >
              <Columns2 size={11} /> Split
            </button>
          </div>

          {props.sessionId && parsedFiles.length > 0 && (
            <>
              <button
                type="button"
                className="ghost-mini"
                disabled={gitBusy || loading}
                onClick={() => void handleStageAll()}
                title="Stage all changes"
              >
                Stage All
              </button>
              <button
                type="button"
                className={classNames("ghost-mini", commitOpen && "active")}
                disabled={gitBusy}
                aria-expanded={commitOpen}
                onClick={() => setCommitOpen((v) => !v)}
                title="Commit changes"
              >
                <GitCommitHorizontal size={12} /> Commit…
              </button>
            </>
          )}

          {notes.length > 0 && (
            <button
              type="button"
              className="primary-mini diff-send"
              onClick={() => void sendNotes()}
              disabled={isSending}
              title="Send all notes as one message to the agent"
            >
              <MessageSquarePlus size={12} /> Send {notes.length} note{notes.length > 1 ? "s" : ""}
            </button>
          )}
          <button type="button" className="icon-btn diff-refresh" onClick={() => void load()} title="Refresh">
            <RefreshCw size={13} className={classNames(loading && "spin")} />
          </button>
        </div>
      </div>

      {commitOpen && (
        <form className="diff-commit-form" onSubmit={(e) => void handleCommit(e)}>
          <input
            type="text"
            className="diff-commit-input"
            aria-label="Commit message"
            placeholder="Commit message…"
            autoFocus
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setCommitOpen(false);
              }
            }}
          />
          <label className="diff-commit-stage-check">
            <input
              type="checkbox"
              checked={stageAllOnCommit}
              onChange={(e) => setStageAllOnCommit(e.target.checked)}
            />
            <span>Stage all</span>
          </label>
          <button
            type="submit"
            className="primary-mini"
            disabled={gitBusy || !commitMessage.trim()}
          >
            {gitBusy ? "Committing…" : "Commit"}
          </button>
          <button
            type="button"
            className="ghost-mini"
            disabled={gitBusy}
            onClick={() => setCommitOpen(false)}
          >
            Cancel
          </button>
        </form>
      )}

      {props.checkpoints.length > 0 && (
        <button
          type="button"
          className="checkpoints-toggle"
          aria-expanded={showCheckpoints}
          onClick={() => setShowCheckpoints((v) => !v)}
        >
          <RotateCcw size={12} /> Checkpoints ({props.checkpoints.length}) {showCheckpoints ? "▾" : "▸"}
        </button>
      )}
      {showCheckpoints && props.checkpoints.length > 0 && (
        <div className="checkpoint-list">
          {props.checkpoints.slice(0, 12).map((c) => {
            const confirming = confirmAction?.kind === "checkpoint" && confirmAction.checkpoint.id === c.id;
            return (
              <div className="checkpoint-row" key={c.id}>
                <span className="cp-commit">{c.commit.slice(0, 7)}</span>
                <span className="cp-label">{c.label}</span>
                <span className="cp-time">{timeAgo(c.createdAt)}</span>
                {confirming ? (
                  <span className="diff-confirm-inline">
                    <span>Restore?</span>
                    <button
                      type="button"
                      className="primary-mini"
                      onClick={() => { setConfirmAction(null); props.onRestore(c); }}
                    >
                      Confirm
                    </button>
                    <button type="button" className="ghost-mini" onClick={() => setConfirmAction(null)}>Cancel</button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ghost-mini"
                    onClick={() => setConfirmAction({ kind: "checkpoint", checkpoint: c })}
                  >
                    Restore
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className={classNames("diff-workspace", showSidebar && parsedFiles.length > 0 && "with-sidebar")}>
        {showSidebar && parsedFiles.length > 0 && (
          <aside className="diff-sidebar" aria-label="Changed files">
            <div className="diff-sidebar-search">
              <Search size={11} aria-hidden="true" />
              <input
                type="search"
                aria-label="Filter changed files"
                placeholder="Filter files…"
                value={fileFilter}
                onChange={(e) => setFileFilter(e.target.value)}
              />
              {fileFilter && (
                <button type="button" className="icon-btn" aria-label="Clear filter" onClick={() => setFileFilter("")}>
                  <X size={10} />
                </button>
              )}
            </div>
            <div className="diff-sidebar-list">
              {filteredFiles.map((f) => {
                const isViewed = Boolean(viewedFiles[f.path]);
                const isSelected = activeFile === f.path;
                return (
                  <div
                    key={f.path}
                    className={classNames("diff-sidebar-item", isSelected && "active", isViewed && "viewed")}
                  >
                    <button
                      type="button"
                      className={classNames("diff-viewed-btn", isViewed && "checked")}
                      aria-pressed={isViewed}
                      title={isViewed ? "Mark as unviewed" : "Mark as viewed"}
                      onClick={() => toggleViewed(f.path)}
                    >
                      <Check size={10} />
                    </button>
                    <button
                      type="button"
                      className="diff-sidebar-file-btn"
                      onClick={() => selectSidebarFile(f.path)}
                      title={f.path}
                    >
                      <span className={classNames("git-badge", `git-badge-${f.status.toLowerCase()}`)}>{f.status}</span>
                      <span className="diff-sidebar-name">{baseName(f.path)}</span>
                      <span className="diff-sidebar-counts">
                        {f.adds > 0 && <em className="add-text">+{f.adds}</em>}
                        {f.dels > 0 && <em className="del-text">−{f.dels}</em>}
                      </span>
                    </button>
                  </div>
                );
              })}
              {filteredFiles.length === 0 && (
                <p className="diff-sidebar-empty">No files match.</p>
              )}
            </div>
          </aside>
        )}

        <div className="diff-body">
          {error && <div className="diff-error">{error}</div>}
          {!error && !diff.trim() && !loading && files.length === 0 && <p className="canvas-empty">No file changes yet.</p>}
          {!error && !diff.trim() && !loading && files.length > 0 && (
            <div className="diff-file-only-list">
              {parsedFiles.map((file) => (
                <div
                  key={file.path}
                  ref={(el) => { fileRefs.current[file.path] = el; }}
                  className="diff-file-card"
                >
                  <div className="diff-file-header">
                    <span className={classNames("git-badge", `git-badge-${file.status.toLowerCase()}`)}>{file.status}</span>
                    <span className="diff-file-path">{file.path}</span>
                    {props.sessionId && (
                      confirmAction?.kind === "file" && confirmAction.file === file.path ? (
                        <span className="diff-confirm-inline">
                          <span>Revert file?</span>
                          <button
                            type="button"
                            className="primary-mini"
                            disabled={revertingKey === `file:${file.path}`}
                            onClick={() => void executeRevert({ kind: "file", file: file.path })}
                          >
                            {revertingKey === `file:${file.path}` ? "Reverting…" : "Confirm"}
                          </button>
                          <button type="button" className="ghost-mini" onClick={() => setConfirmAction(null)}>Cancel</button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="ghost-mini diff-revert-btn"
                          onClick={() => setConfirmAction({ kind: "file", file: file.path })}
                        >
                          <Undo2 size={11} /> Revert
                        </button>
                      )
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {diff.trim() && (
            <div className={classNames("diff-full", viewMode === "split" && "split")}>
              {parsedFiles.filter((f) => f.hasPatchRows).map((file) => {
                const isViewed = Boolean(viewedFiles[file.path]);
                const confirmingFile = confirmAction?.kind === "file" && confirmAction.file === file.path;
                return (
                  <section
                    key={file.path}
                    ref={(el) => { fileRefs.current[file.path] = el as HTMLDivElement | null; }}
                    className="diff-file-section"
                  >
                    <div className="diff-file-header">
                      <button
                        type="button"
                        className={classNames("diff-viewed-btn", isViewed && "checked")}
                        aria-pressed={isViewed}
                        title={isViewed ? "Viewed" : "Mark as viewed"}
                        onClick={() => toggleViewed(file.path)}
                      >
                        <Check size={10} />
                      </button>
                      <span className={classNames("git-badge", `git-badge-${file.status.toLowerCase()}`)}>{file.status}</span>
                      <span className="diff-file-path" title={file.path}>{file.path}</span>
                      <span className="diff-file-counts">
                        <span className="add-text">+{file.adds}</span>
                        <span className="del-text">−{file.dels}</span>
                      </span>
                      {props.sessionId && (
                        confirmingFile ? (
                          <span className="diff-confirm-inline">
                            <span>Revert all changes in {baseName(file.path)}?</span>
                            <button
                              type="button"
                              className="primary-mini"
                              disabled={revertingKey === `file:${file.path}`}
                              onClick={() => void executeRevert({ kind: "file", file: file.path })}
                            >
                              {revertingKey === `file:${file.path}` ? "Reverting…" : "Confirm"}
                            </button>
                            <button type="button" className="ghost-mini" onClick={() => setConfirmAction(null)}>Cancel</button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="ghost-mini diff-revert-btn"
                            title={`Revert ${file.path}`}
                            onClick={() => setConfirmAction({ kind: "file", file: file.path })}
                          >
                            <Undo2 size={11} /> Revert
                          </button>
                        )
                      )}
                    </div>

                    {file.hunks.map((hunk) => {
                      const confirmingHunk = confirmAction?.kind === "hunk" && confirmAction.hunkId === hunk.id;
                      const splitPairs = viewMode === "split"
                        ? buildSplitPairs(rows, hunk.startIndex, hunk.endIndex)
                        : null;

                      return (
                        <div key={hunk.id} className="diff-hunk-block">
                          <div className="diff-line diff-hunk diff-hunk-bar">
                            <span className="diff-hunk-title">{hunk.headerText}</span>
                            {props.sessionId && (
                              confirmingHunk ? (
                                <span className="diff-confirm-inline">
                                  <span>Revert hunk?</span>
                                  <button
                                    type="button"
                                    className="primary-mini"
                                    disabled={revertingKey === `hunk:${hunk.id}`}
                                    onClick={() => void executeRevert({
                                      kind: "hunk",
                                      hunkId: hunk.id,
                                      file: file.path,
                                      patch: hunk.patch,
                                    })}
                                  >
                                    {revertingKey === `hunk:${hunk.id}` ? "Reverting…" : "Confirm"}
                                  </button>
                                  <button type="button" className="ghost-mini" onClick={() => setConfirmAction(null)}>Cancel</button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  className="ghost-mini diff-hunk-revert-btn"
                                  title="Revert this hunk"
                                  onClick={() => setConfirmAction({
                                    kind: "hunk",
                                    hunkId: hunk.id,
                                    file: file.path,
                                    patch: hunk.patch,
                                  })}
                                >
                                  <Undo2 size={10} /> Revert hunk
                                </button>
                              )
                            )}
                          </div>

                          {viewMode === "unified" ? (
                            rows.slice(hunk.startIndex, hunk.endIndex + 1).map((row, offset) => {
                              const i = hunk.startIndex + offset;
                              return (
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
                                        type="button"
                                        className="diff-gutter"
                                        title="Add a review note on this line (c; Shift-click to extend the range)"
                                        onFocus={() => setCurrentIndex(i)}
                                        onClick={(e) => startNote(i, e.shiftKey)}
                                      >+</button>
                                    )}
                                    <span className="diff-ln-col" aria-hidden="true">{row.oldLine ?? ""}</span>
                                    <span className="diff-ln-col" aria-hidden="true">{row.newLine ?? ""}</span>
                                    <span className="diff-text">{renderDiffLineSource(row, highlightedRows[i])}</span>
                                  </div>
                                  {draft && i === draft.end && renderDraftEditor()}
                                  {noteAfter.get(i)?.map((note) => renderNote(note))}
                                </div>
                              );
                            })
                          ) : (
                            <div className="diff-split-table">
                              {splitPairs!.map((pair, pairIdx) => {
                                const leftRow = pair.leftIndex !== null ? rows[pair.leftIndex] : null;
                                const rightRow = pair.rightIndex !== null ? rows[pair.rightIndex] : null;
                                const showDraft = draft && (draft.end === pair.leftIndex || draft.end === pair.rightIndex);
                                const rowNotes: PlacedNote[] = [];
                                if (pair.leftIndex !== null) rowNotes.push(...(noteAfter.get(pair.leftIndex) ?? []));
                                if (pair.rightIndex !== null && pair.rightIndex !== pair.leftIndex) {
                                  rowNotes.push(...(noteAfter.get(pair.rightIndex) ?? []));
                                }
                                return (
                                  <div key={pairIdx} className="diff-split-row-wrap">
                                    <div className="diff-split-row">
                                      <div
                                        className={classNames(
                                          "diff-split-cell diff-split-left",
                                          leftRow?.cls,
                                          !leftRow && "empty",
                                        )}
                                        aria-current={pair.leftIndex !== null && currentIndex === pair.leftIndex ? "true" : undefined}
                                        onClick={() => {
                                          if (pair.leftIndex !== null && leftRow?.nottable) {
                                            setCurrentIndex(pair.leftIndex);
                                            gutterRefs.current[pair.leftIndex]?.focus({ preventScroll: true });
                                          }
                                        }}
                                      >
                                        {leftRow?.nottable && pair.leftIndex !== null && (
                                          <button
                                            ref={(element) => {
                                              if (pair.leftIndex !== null) gutterRefs.current[pair.leftIndex] = element;
                                            }}
                                            type="button"
                                            className="diff-gutter"
                                            title="Add a review note on this line"
                                            onFocus={() => pair.leftIndex !== null && setCurrentIndex(pair.leftIndex)}
                                            onClick={(e) => pair.leftIndex !== null && startNote(pair.leftIndex, e.shiftKey)}
                                          >+</button>
                                        )}
                                        <span className="diff-ln-col" aria-hidden="true">{leftRow?.oldLine ?? ""}</span>
                                        <span className="diff-text">
                                          {leftRow && pair.leftIndex !== null
                                            ? renderDiffLineSource(leftRow, highlightedRows[pair.leftIndex])
                                            : " "}
                                        </span>
                                      </div>

                                      <div
                                        className={classNames(
                                          "diff-split-cell diff-split-right",
                                          rightRow?.cls,
                                          !rightRow && "empty",
                                        )}
                                        aria-current={pair.rightIndex !== null && currentIndex === pair.rightIndex ? "true" : undefined}
                                        onClick={() => {
                                          if (pair.rightIndex !== null && rightRow?.nottable) {
                                            setCurrentIndex(pair.rightIndex);
                                            gutterRefs.current[pair.rightIndex]?.focus({ preventScroll: true });
                                          }
                                        }}
                                      >
                                        {rightRow?.nottable && pair.rightIndex !== null && pair.rightIndex !== pair.leftIndex && (
                                          <button
                                            ref={(element) => {
                                              if (pair.rightIndex !== null) gutterRefs.current[pair.rightIndex] = element;
                                            }}
                                            type="button"
                                            className="diff-gutter"
                                            title="Add a review note on this line"
                                            onFocus={() => pair.rightIndex !== null && setCurrentIndex(pair.rightIndex)}
                                            onClick={(e) => pair.rightIndex !== null && startNote(pair.rightIndex, e.shiftKey)}
                                          >+</button>
                                        )}
                                        <span className="diff-ln-col" aria-hidden="true">{rightRow?.newLine ?? ""}</span>
                                        <span className="diff-text">
                                          {rightRow && pair.rightIndex !== null
                                            ? renderDiffLineSource(rightRow, highlightedRows[pair.rightIndex])
                                            : " "}
                                        </span>
                                      </div>
                                    </div>
                                    {showDraft && renderDraftEditor()}
                                    {rowNotes.map((note) => renderNote(note))}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </section>
                );
              })}
              {diff.split("\n").length > 20_000 && <div className="diff-more">Diff truncated at 20,000 lines.</div>}
            </div>
          )}
          {unplacedNotes.map((note) => renderNote(note, true))}
        </div>
      </div>
    </div>
  );
}
