import { useEffect, useRef, useState } from "react";
import { attachmentUrl, fileRawUrl } from "./api";
import { ArtifactLink } from "./ArtifactLink";
import { failureLabel } from "./failures";
import { ImageLightbox, type LightboxImage } from "./ImageLightbox";
import type { AttachmentRef, Risk, ToolResultLike } from "./tool-types";
import { classNames, fmtDuration, stringifyInput, toolSubject, toolVerb } from "./util";

/** Ticking elapsed time for an in-flight step, so "working" is unmistakable. */
function LiveClock({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="toolcard-time">{fmtDuration(Math.max(0, now - startedAt))}</span>;
}

function diffClass(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "diff-meta";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
  if (line.startsWith("diff --git")) return "diff-file";
  return "";
}

export function DiffView({ text }: { text: string }) {
  return (
    <div className="diff-view">
      {text.split("\n").map((line, i) => (
        <div key={i} className={classNames("diff-line", diffClass(line))}>{line || " "}</div>
      ))}
    </div>
  );
}

function diffCounts(content: string): { adds: number; dels: number } {
  let adds = 0;
  let dels = 0;
  for (const line of content.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) continue;
    if (line.startsWith("+")) adds++;
    else if (line.startsWith("-")) dels++;
  }
  return { adds, dels };
}

/** One-line ⎿ preview of a tool result, Claude-Code style. */
function resultSummary(name: string, content: string): string {
  if (!content.trim()) return "done";
  if ((name === "Edit" || name === "Write" || name === "NotebookEdit") && /^[-+@ ]/m.test(content)) {
    const { adds, dels } = diffCounts(content);
    return `${adds} added · ${dels} removed`;
  }
  const line = content.split("\n").find((l) => l.trim()) ?? "";
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? flat.slice(0, 89) + "…" : flat;
}

export function ToolCard(props: {
  name: string;
  input: unknown;
  result?: ToolResultLike;
  durationMs?: number;
  risk?: Risk;
  live?: boolean;
  startedAt?: number;
  defaultOpen?: boolean;
  loadOutput?: (signal: AbortSignal) => Promise<ToolResultLike>;
  onOpenFile?: (path: string, mediaType?: string) => void;
  sessionId?: string;
  /** Opens the fullscreen screenshot viewer with these images, starting at index. */
  onViewShots?: (images: LightboxImage[], index: number) => void;
}) {
  const [open, setOpen] = useState(Boolean(props.defaultOpen || props.result?.isError));
  const [expanded, setExpanded] = useState(false);
  const [showInput, setShowInput] = useState(false);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const liveNow = Boolean(props.live && !props.result);
  const [output, setOutput] = useState<ToolResultLike>();
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loader = useRef(props.loadOutput);
  loader.current = props.loadOutput;
  const deferred = Boolean(props.loadOutput);
  useEffect(() => {
    if (!open || !deferred || output || !loader.current) return;
    const abort = new AbortController();
    setLoadError(false);
    void loader.current(abort.signal).then((result) => { if (!abort.signal.aborted) setOutput(result); })
      .catch(() => { if (!abort.signal.aborted) setLoadError(true); });
    return () => abort.abort();
  }, [open, deferred, output, attempt]);
  const result = output ?? props.result;
  const input = output?.metadata?.toolInput ?? props.input;
  const subject = toolSubject(props.name, input);
  const subjectPath = typeof (props.input as { file_path?: unknown } | undefined)?.file_path === "string"
    ? (props.input as { file_path: string }).file_path
    : undefined;
  const content = result?.content ?? "";
  const isDiff = (props.name === "Edit" || props.name === "Write") && /^[-+@ ]/m.test(content);
  const shown = expanded ? content : content.slice(0, 5500);
  const truncated = content.length > shown.length;
  const attachments = (result?.attachments ?? []) as AttachmentRef[];
  // Thumbnails for image attachments (screenshots, inspected video frames).
  // The attachment endpoint covers the private attachments dir and .chorux/tmp;
  // files elsewhere (workspace, MCP artifacts) fall back to the session file route.
  const images = attachments.filter((item) => item.kind === "image" && !/^https?:/i.test(item.path));
  const imageList = images.map((image) => ({
    src: attachmentUrl(image.path),
    fallbackSrc: fileRawUrl(image.path, props.sessionId),
    label: image.label ?? image.path.split("/").at(-1),
    path: image.path,
    mediaType: image.mediaType,
  }));
  const counts = (result?.metadata?.diffCounts as { adds: number; dels: number } | undefined) ?? (isDiff ? diffCounts(content) : undefined);
  const bullet = liveNow
    ? "running"
    : props.result?.isError ? "error" : props.result ? "done" : "idle";

  return (
    <div className={classNames("toolcard", props.result?.isError && "toolcard-error", props.live && "toolcard-live")}>
      <button className={classNames("toolcard-head", props.result?.isError && "error")} onClick={() => setOpen((v) => !v)}>
        <span className={classNames("tool-bullet", bullet)} />
        <span className={classNames("tool-verb", liveNow && "live")}>{toolVerb(props.name, liveNow, input)}</span>
        {subject && (
          props.onOpenFile && (subjectPath || /^(\/|~|\.\/)/.test(subject.trim()))
            ? <span className="tool-subject link" onClick={(e) => { e.stopPropagation(); const p = subjectPath ?? subject.trim(); props.onOpenFile!(p.startsWith("~") ? p : p); }}>{subject.replace(/\s+/g, " ").slice(0, 90)}</span>
            : <span className="tool-subject">{subject.replace(/\s+/g, " ").slice(0, 90)}</span>
        )}
        {counts && (counts.adds > 0 || counts.dels > 0) && (
          <span className="tool-batch-diff">
            <em className="add">+{counts.adds}</em>
            <em className="del">−{counts.dels}</em>
          </span>
        )}
        {props.result?.isError && <span className="tool-failed">{result?.failure ? failureLabel(result.failure) : "Failed"}</span>}
        {liveNow && props.startedAt ? <LiveClock startedAt={props.startedAt} /> : null}
        {props.durationMs !== undefined && <span className="toolcard-time">{fmtDuration(props.durationMs)}</span>}
      </button>

      {props.result && (
        <div className="tool-preview"><span className="tree-glyph">⎿</span><span>{resultSummary(props.name, content)}</span></div>
      )}

      {imageList.length > 0 && (
        <div className="tool-screenshots" aria-label="Screenshots">
          {imageList.map((image, i) => (
            <button key={images[i].path} type="button" className="tool-screenshot" title={`${image.label} · click to view fullscreen`}
              onClick={() => (props.onViewShots ? props.onViewShots(imageList, i) : setLightbox(i))}>
              <img src={image.src} alt={image.label} loading="lazy" onError={(event) => {
                const node = event.currentTarget;
                if (node.dataset.fallback) return;
                node.dataset.fallback = "1";
                node.src = fileRawUrl(images[i].path, props.sessionId);
              }} />
            </button>
          ))}
        </div>
      )}
      {lightbox !== null && imageList.length > 0 && (
        <ImageLightbox images={imageList} index={lightbox} sessionId={props.sessionId} onClose={() => setLightbox(null)} onOpenFile={props.onOpenFile} />
      )}

      {attachments.length > images.length && <div className="toolcard-attachments" aria-label="Tool files">
        {attachments.filter((file) => file.kind !== "image" || /^https?:/i.test(file.path)).map((file) => props.onOpenFile
          ? <ArtifactLink key={file.path} {...file} onOpen={props.onOpenFile} />
          : <span key={file.path} className="attachment-ref" title={file.path}>{file.label ?? file.path.split("/").at(-1)}</span>)}
      </div>}

      {open && (
        <div className="toolcard-body">
          {deferred && !output && (loadError
            ? <button className="ghost-mini" onClick={() => setAttempt((n) => n + 1)}>Retry loading output</button>
            : <span className="tool-preview">Loading full output…</span>)}
          <div className="toolcard-actions">
            <button className="ghost-mini" onClick={() => setShowInput((v) => !v)}>{showInput ? "Hide input" : "Input"}</button>
            {content && (
              <button className="ghost-mini" onClick={async () => { try { await navigator.clipboard.writeText(content); } catch { /* ignore */ } }}>Copy output</button>
            )}
          </div>
          {showInput && (
            <pre className="toolcard-pre input">{stringifyInput(input, 5000)}</pre>
          )}
          {content && (isDiff ? <DiffView text={shown} /> : <pre className="toolcard-pre">{shown}</pre>)}
          {truncated && <button className="ghost-mini" onClick={() => setExpanded(true)}>Show full output ({content.length.toLocaleString()} chars)</button>}

        </div>
      )}
    </div>
  );
}
