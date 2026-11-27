import { useState, useEffect } from "react";
import { RotateCcw, X } from "lucide-react";
import type { Checkpoint } from "./types";

interface Props {
  open: boolean;
  checkpoints: Checkpoint[];
  initialCheckpoint?: Checkpoint | null;
  busy?: boolean;
  onClose: () => void;
  onRewind: (checkpointId: string, scope: "both" | "code" | "chat") => Promise<void> | void;
}

export function RewindModal({ open, checkpoints, initialCheckpoint, busy, onClose, onRewind }: Props) {
  const ordered = [...checkpoints].reverse();
  const [selectedId, setSelectedId] = useState<string>(initialCheckpoint?.id ?? ordered[0]?.id ?? "");
  const [scope, setScope] = useState<"both" | "code" | "chat">("both");

  useEffect(() => {
    if (!open) return;
    setSelectedId(initialCheckpoint?.id ?? ordered[0]?.id ?? "");
  }, [open, initialCheckpoint?.id, checkpoints.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Rewind workspace or conversation" onClick={onClose}>
      <div className="rewind-modal" onClick={(e) => e.stopPropagation()}>
        <div className="shortcuts-head">
          <span><RotateCcw size={13} style={{ marginRight: 6, verticalAlign: -2 }} />Rewind Session</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        <div className="rewind-scopes" role="radiogroup" aria-label="Rewind scope">
          <button type="button" className={scope === "both" ? "active" : ""} onClick={() => setScope("both")}>
            <strong>Code &amp; Chat</strong>
            <span>Restore files and truncate conversation back to checkpoint</span>
          </button>
          <button type="button" className={scope === "code" ? "active" : ""} onClick={() => setScope("code")}>
            <strong>Code Only</strong>
            <span>Restore workspace files and keep chat history</span>
          </button>
          <button type="button" className={scope === "chat" ? "active" : ""} onClick={() => setScope("chat")}>
            <strong>Chat Only</strong>
            <span>Truncate messages after checkpoint and keep disk files</span>
          </button>
        </div>

        <div className="rewind-list">
          {!ordered.length ? (
            <div className="rewind-empty">No checkpoints saved in this session yet.</div>
          ) : ordered.map((cp) => (
            <button
              key={cp.id}
              type="button"
              className={`rewind-row ${selectedId === cp.id ? "selected" : ""}`}
              onClick={() => setSelectedId(cp.id)}
            >
              <span className="rewind-turn">Turn {cp.turn}</span>
              <span className="rewind-label">{cp.label}</span>
              <span className="rewind-time">{new Date(cp.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            </button>
          ))}
        </div>

        <div className="rewind-footer">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="primary"
            disabled={!selectedId || busy}
            onClick={() => selectedId && void onRewind(selectedId, scope)}
          >
            {busy ? "Rewinding…" : "Rewind"}
          </button>
        </div>
      </div>
    </div>
  );
}
