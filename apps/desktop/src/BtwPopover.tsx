import { useEffect } from "react";
import { Sparkles, X } from "lucide-react";
import { Markdown } from "./Markdown";

export interface BtwState {
  loading?: boolean;
  question: string;
  answer?: string;
  error?: string;
  model?: string;
  durationMs?: number;
}

interface Props {
  btw: BtwState | null;
  onClose: () => void;
  onOpenFile?: (path: string) => void;
}

export function BtwPopover({ btw, onClose, onOpenFile }: Props) {
  useEffect(() => {
    if (!btw) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [btw, onClose]);

  if (!btw) return null;

  return (
    <div className="btw-popover" role="region" aria-label="/btw side answer">
      <div className="btw-head">
        <Sparkles size={13} />
        <span className="btw-tag">/btw</span>
        <span className="btw-question" title={btw.question}>{btw.question}</span>
        {btw.durationMs !== undefined && <span className="btw-meta">{(btw.durationMs / 1000).toFixed(1)}s</span>}
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Dismiss side answer">
          <X size={13} />
        </button>
      </div>
      <div className="btw-body">
        {btw.loading ? (
          <span className="btw-loading">Thinking privately (not saved to chat history)…</span>
        ) : btw.error ? (
          <span className="btw-error">{btw.error}</span>
        ) : (
          <Markdown text={btw.answer ?? ""} onOpenFile={onOpenFile} />
        )}
      </div>
    </div>
  );
}
